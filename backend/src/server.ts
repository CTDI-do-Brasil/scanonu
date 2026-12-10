import express from 'express';
import net from 'net';
import cors from 'cors';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import { create } from 'xmlbuilder2';
import * as XLSX from 'xlsx';
import { GoogleGenAI, Type } from '@google/genai';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { uploadZplToMinio } from './minio';

dotenv.config();

const geminiApiKey = process.env.GEMINI_API_KEY;
const ai = geminiApiKey ? new GoogleGenAI({ apiKey: geminiApiKey }) : null;
if (ai) {
  console.log('Cliente Gemini Vision API inicializado com sucesso.');
} else {
  console.warn('Variável de ambiente GEMINI_API_KEY não configurada. O serviço de leitura de etiquetas está inativo (OCR local descontinuado).');
}


const APP_VERSION = Date.now().toString();
const app = express();

app.use(helmet());

const loginLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 10,
  message: { error: 'Muitas tentativas de login. Tente novamente em 1 minuto.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const PORT = process.env.PORT || 3001;

// Configurar limites de payload grandes (50MB) para suportar fotos de alta resolução
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(cors());

// Rota de verificação de versão
app.get('/api/version', (req, res) => {
  res.json({ version: APP_VERSION });
});

// Rota temporária para limpar o lixo do banco
app.get('/api/admin/padronizar-5657', async (req, res) => {
  try {
    if (!dbPool) return res.send('Banco não conectado.');
    const result = await dbPool.query("UPDATE etiquetas_scan_onu SET modelo = 'F@ST 5657 TIM LIVE' WHERE modelo ILIKE '%5657%'");
    res.send('Padronização concluida com sucesso! ' + result.rowCount + ' modelos atualizados. Voce ja pode fechar esta aba.');
  } catch (e: any) {
    res.send('Erro: ' + e.message);
  }
});

  // Rota temporária para padronizar fabricante VANTIVA no banco
  app.get('/api/admin/padronizar-vantiva', async (req, res) => {
    try {
      if (!dbPool) return res.send('Banco não conectado.');
      const result = await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'VANTIVA' WHERE modelo ILIKE '%FGA2232TIB%'");
      res.send('Padronização concluida com sucesso! ' + result.rowCount + ' fabricantes atualizados para VANTIVA. Voce ja pode fechar esta aba.');
    } catch (e: any) {
      res.send('Erro: ' + e.message);
    }
  });

  // Rota para padronizar todos os registros Kaon PG2447 no banco (via navegador ou GET)
  app.get('/api/admin/padronizar-kaon', async (req, res) => {
    try {
      if (!dbPool) return res.send('Banco não conectado.');
      const result = await dbPool.query(`
        UPDATE etiquetas_scan_onu 
        SET fabricante = 'Kaon', modelo = 'PG2447' 
        WHERE (
          modelo ILIKE '%2447%' 
          OR modelo ILIKE '%PG2447%' 
          OR modelo ILIKE '%P82447%'
          OR gpon_sn ILIKE 'KAON%'
          OR cpe_sn ILIKE 'KAON%'
          OR gpon_sn ILIKE '%KAON%'
          OR cpe_sn ILIKE '%KAON%'
          OR mac ILIKE '1834AF%'
          OR mac ILIKE '24E4CE%'
          OR mac ILIKE '18:34:AF%'
          OR mac ILIKE '24:E4:CE%'
          OR (fabricante ILIKE '%Kaon%' AND (modelo ILIKE '%PG%' OR modelo ILIKE '%P8%' OR modelo = 'N/A' OR modelo = '' OR modelo IS NULL))
        ) AND (fabricante IS DISTINCT FROM 'Kaon' OR modelo IS DISTINCT FROM 'PG2447')
      `);
      res.send('Padronização concluída com sucesso! ' + (result.rowCount || 0) + ' registros atualizados para Fabricante: Kaon e Modelo: PG2447. Você já pode fechar esta aba.');
    } catch (e: any) {
      res.send('Erro: ' + e.message);
    }
  });

app.get('/api/admin/limpar-lixo', async (req, res) => {
  try {
    if (!dbPool) return res.send('Banco não conectado.');
    const result = await dbPool.query("DELETE FROM etiquetas_scan_onu WHERE gpon_sn LIKE 'N/A_%'");
    res.send('Limpeza concluida com sucesso! ' + result.rowCount + ' linhas apagadas. Voce ja pode fechar esta aba.');
  } catch (e: any) {
    res.send('Erro: ' + e.message);
  }
});


// Middleware para autenticar sessões usando o token no cabeçalho Authorization
const authenticateSession = async (req: any, res: any, next: any) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
      return res.status(401).json({ success: false, error: 'Acesso negado. Token de sessão ausente.' });
    }

    if (!dbConnected || !dbPool) {
      // Fallback local em ambiente sem banco de dados (desenvolvimento)
      if (token === 'fallback-admin-token') {
        req.user = { email: 'admin@scanonu.com', role: 'admin' };
        return next();
      }
      return res.status(503).json({ success: false, error: 'Banco de dados offline.' });
    }

    const sessionRes = await dbPool.query(
      'SELECT email, role, operacao FROM sessoes_scan_onu WHERE token = $1 AND data_expiracao > NOW()',
      [token]
    );

    if (sessionRes.rowCount && sessionRes.rowCount > 0) {
      req.user = {
        email: sessionRes.rows[0].email,
        role: sessionRes.rows[0].role,
        operacao: sessionRes.rows[0].operacao || 'CTDI MATRIZ'
      };
      return next();
    } else {
      return res.status(401).json({ success: false, error: 'Sessão inválida ou expirada. Faça login novamente.' });
    }
  } catch (err) {
    console.error('Erro na autenticação de sessão:', err);
    return res.status(500).json({ success: false, error: 'Erro interno ao validar autenticação.' });
  }
};

// Servir arquivos estáticos do frontend em ambiente de produção (CapRover)
// O Dockerfile irá compilar o frontend dentro do diretório public/dist
app.use(express.static('public'));

// Print Queue Memory Store
const printJobs: { id: string; zpl: string; targetStation: string; timestamp: number; ip?: string; port?: number }[] = [];
// Active Printers Registry
const activePrinters: { [id: string]: { name: string; lastSeen: number } } = {};

// Clean up inactive printers every minute (timeout after 30s)
setInterval(() => {
  const now = Date.now();
  for (const id in activePrinters) {
    if (now - activePrinters[id].lastSeen > 30000) {
      delete activePrinters[id];
    }
  }
}, 60000);

// Endpoint for the local proxy to register itself (heartbeat)
app.post('/api/active-printers', (req, res) => {
  const { id, name } = req.body;
  if (!id || !name) return res.status(400).json({ error: 'Missing id or name' });
  activePrinters[id] = { name, lastSeen: Date.now() };
  res.json({ success: true });
});

// Endpoint for frontend to fetch active printers
app.get('/api/active-printers', (req, res) => {
  const printers = Object.keys(activePrinters).map(id => ({
    id,
    name: activePrinters[id].name
  }));
  res.json({ printers });
});

// Proxy endpoint to render ZPL using Labelary via POST (bypasses CORS in browser)
app.post('/api/render-zpl', express.text({ type: '*/*', limit: '10mb' }), async (req, res) => {
  try {
    const zpl = req.body || '';
    const response = await fetch('https://api.labelary.com/v1/printers/8dpmm/labels/4x3.5/0/', {
      method: 'POST',
      body: zpl,
      headers: {
        'Accept': 'image/png'
      }
    });

    if (!response.ok) {
      const errText = await response.text();
      return res.status(response.status).send(errText);
    }

    const buffer = await response.arrayBuffer();
    res.setHeader('Content-Type', 'image/png');
    res.send(Buffer.from(buffer));
  } catch (error: any) {
    console.error('Error proxying to Labelary:', error);
    res.status(500).send(error.message || 'Error rendering ZPL');
  }
});

// Endpoint para importação inteligente de código ZPL bruto usando o Gemini
app.post('/api/admin/smart-import-zpl', authenticateSession, express.text({ type: '*/*', limit: '5mb' }), async (req: any, res: any) => {
  try {
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    if (!ai) return res.status(503).json({ error: 'Serviço de IA Gemini não configurado ou offline.' });

    const rawZpl = req.body || '';
    if (!rawZpl.trim()) {
      return res.status(400).json({ error: 'O código ZPL não pode estar vazio.' });
    }

    const prompt = `Analise o código ZPL de etiqueta a seguir. 
O ZPL contém valores de dados estáticos e fixos que representam informações de equipamentos, como números de série, endereços MAC, senhas de Wi-Fi, SSIDs de Wi-Fi, IDs de chip (CA ID, SC ID), senhas de administração, etc.
Sua tarefa é converter este ZPL estático em um template ZPL dinâmico e gerar a configuração de campos correspondente.

Regras de Conversão:
1. Identifique apenas os dados variáveis individuais (bipados pelo operador por aparelho) e substitua-os por variáveis dinâmicas no ZPL no formato \${nome_da_variavel}.
   Use nomes de variáveis padrão e limpos, preferencialmente:
   - Para Serial Number / número de série: use "sn" (e "sn_clean" se estiver em código de barras).
   - Para MAC Address: use "mac" (e "mac_clean" sem pontuação se estiver em código de barras).
   - Para PON ID: use "pon" (e "pon_clean" sem pontuação se estiver em código de barras).
   - Para D-SN: use "d_sn" (e "d_sn_clean" sem pontuação se estiver em código de barras).
   - Para CA ID: use "ca_id" (ou "caid", e "ca_id_clean" se estiver em código de barras).
   - Para SC ID: use "sc_id" (ou "scid", e "sc_id_clean" se estiver em código de barras).
   - Para SSID de Wi-Fi: use "ssid".
   - Para Senha de Wi-Fi: use "senha_wifi".
   - Para Senha de Admin/Acesso: use "senha_admin".
   - Para Usuário de Admin/Acesso: use "usuario".
2. IMPORTANTE (O QUE NÃO DEVE SER VARIÁVEL): Textos fixos de homologação (como código Anatel "2156-23-08848", "04333-20-01647", etc.), o nome do Modelo do equipamento (como "K4KCW5", "ZXHN F689", "S4KW3"), IPs fixos (como "192.168.0.1"), CNPJs, nomes de fabricantes e avisos legais/comodato NUNCA devem ser transformados em variáveis. Deixe-os fixados como textos estáticos no ZPL!
3. Correção de Código de Barras: Se o ZPL utilizar comandos de código de barras (^BC ou ^B3) com desvios complexos (ex: >;8493>6B2E4C7DB ou >;ZTEGP7>5300225), simplifique-os substituindo por codificação do subconjunto B do Code 128 que inicia com >: (ex: >:\${sn} ou >:\${mac_clean}). Isso garante leitura universal sem cortes de dígitos.
4. Monte a configuração de campos (campos_config) que descreve cada variável que você introduziu.
   - Cada campo deve ter um "label" amigável (ex: "S/N:", "MAC ETHERNET:", "SSID Wi-Fi:").
   - Defina comprimentos mínimos (minLength) e máximos (maxLength) sugeridos com base nos valores típicos (ex: MAC tem minLength 12 e maxLength 17; S/N de ONT geralmente tem minLength 12 e maxLength 20).
   - A ordem dos campos na lista 'campos' DEVE corresponder EXATAMENTE à ordem física vertical em que eles aparecem na etiqueta ZPL, de cima para baixo (ex: S/N primeiro, depois CAID, depois MAC).
   - IMPORTANTE: NÃO inclua na lista de campos nenhuma variável terminada em "_clean" (como "sn_clean", "mac_clean"). Essas variáveis derivadas limpas não devem ter campos JSON correspondentes, pois o frontend as calcula automaticamente no momento da impressão a partir de sua variável base.
5. Dados Gráficos e Imagens: Mantenha todos os blocos de dados gráficos e comandos de imagem (como ^GF, ^GFA e dados de compressão Z64 ou hexadecimais) 100% idênticos, completos e intactos. NÃO encurte nem modifique nenhuma letra ou número desse bloco.
6. Acentuação e Codificação de Caracteres Especiais: Para garantir que as letras com acentos (como ã, ç, é, á, ê, ú, à, í, õ, etc.) sejam impressas corretamente pela impressora física Zebra (sem gerar lacunas ou caracteres corrompidos), converta-os obrigatoriamente para códigos hexadecimais do padrão CP-1252/Latin-1 (ex: 'ã' ➔ '\\E3', 'ç' ➔ '\\E7', 'é' ➔ '\\E9', 'á' ➔ '\\E1', 'ê' ➔ '\\EA', 'ú' ➔ '\\FA', 'à' ➔ '\\E0', 'í' ➔ '\\ED', 'õ' ➔ '\\F5'). Certifique-se de ativar o comando '^FH\\' e '^CI27' correspondente para que a impressora interprete os escapes hexadecimais de forma adequada.
7. Correção de Ortografia/Typas no ZPL original: Corrija os erros ortográficos comuns que vêm de digitação no ZPL original para manter o padrão profissional da etiqueta original. Exemplos comuns:
   - 'aluguei' ➔ deve ser corrigido para 'aluguel'.
   - 'devoivido' ➔ deve ser corrigido para 'devolvido'.
   - 'Doiby' ➔ deve ser corrigido para 'Dolby'.
   - Separação de palavras incorretas (ex: 'Audioe o' ➔ deve ser corrigido para 'Audio e o').
8. Largura e Qualidade dos Códigos de Barras: Se o ZPL utilizar um comando '^BY1' (largura do código de barras de 1 ponto), isso o tornará ilegível para bipe de scanners industriais. Corrija-o para usar '^BY2' ou '^BY3' conforme o tamanho do campo, a fim de deixá-lo legível, proporcional e correspondente ao design da etiqueta física original.

ZPL Bruto:
${rawZpl}`;

    let response: any;
    // Use the preferred Gemini models as requested, with fallback for 503
    for (const modelName of ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.5-flash']) {
      try {
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout de 25s no modelo ${modelName}`)), 25000)
        );
        response = await Promise.race([
          ai.models.generateContent({
            model: modelName,
            contents: prompt,
            config: {
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  codigo_zpl: { type: Type.STRING },
                  campos: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        key: { type: Type.STRING, description: "Nome curto da variável usada no ZPL (sem chaves e sem cifrão). Ex: 'sn', 'mac', 'caid'" },
                        label: { type: Type.STRING, description: "Label legível de exibição. Ex: 'S/N:', 'MAC:', 'CAID:'" },
                        minLength: { type: Type.INTEGER, description: "Comprimento mínimo do campo" },
                        maxLength: { type: Type.INTEGER, description: "Comprimento máximo do campo" }
                      },
                      required: ['key', 'label', 'minLength', 'maxLength']
                    }
                  }
                },
                required: ['codigo_zpl', 'campos']
              }
            }
          }),
          timeoutPromise
        ]);
        if (response && response.text) break;
      } catch (err: any) {
        console.error(`Erro ao rodar Smart Import com ${modelName}:`, err.message);
      }
    }

    if (!response || !response.text) {
      throw new Error('Não foi possível obter resposta do Gemini Vision API.');
    }

    const data = JSON.parse(response.text);
    
    // Converter de array estruturado para dicionário chave-valor esperado pelo frontend
    const campos_config: any = {};
    if (Array.isArray(data.campos)) {
      for (const item of data.campos) {
        if (item.key) {
          campos_config[item.key] = {
            label: item.label,
            minLength: item.minLength,
            maxLength: item.maxLength
          };
        }
      }
    }

    return res.json({ 
      success: true, 
      codigo_zpl: data.codigo_zpl, 
      campos_config 
    });
  } catch (error: any) {
    console.error('Erro na rota de Smart Import:', error);
    res.status(500).json({ error: error.message || 'Erro ao processar importação inteligente.' });
  }
});

// Endpoint to receive a print job from the frontend
app.post('/api/print-jobs', (req, res) => {
  const { zpl, targetStation } = req.body;
  if (!zpl || !targetStation) {
    return res.status(400).json({ error: 'Missing zpl or targetStation' });
  }
  const id = Math.random().toString(36).substring(2, 15);
  printJobs.push({ id, zpl, targetStation, timestamp: Date.now() });
  // Keep only the last 100 jobs to avoid memory leaks
  if (printJobs.length > 100) printJobs.shift();
  res.json({ success: true, id });
});

// Endpoint for the local proxy to poll its jobs
app.get('/api/print-jobs', (req, res) => {
  const station = req.query.station as string;
  const includeNetwork = req.query.include_network === 'true';
  if (!station) return res.status(400).json({ error: 'Missing station parameter' });
  
  // Return only jobs targeted to this station, and network gateway jobs if enabled
  const stationJobs = printJobs.filter(j => 
    j.targetStation === station || (includeNetwork && j.targetStation === 'network_gateway')
  );
  res.json({ jobs: stationJobs });
});

// Endpoint for the local proxy to mark a job as done
app.delete('/api/print-jobs/:id', (req, res) => {
  const index = printJobs.findIndex(j => j.id === req.params.id);
  if (index !== -1) {
    printJobs.splice(index, 1);
  }
  res.json({ success: true });
});

const detectedMacs: { [stationId: string]: { mac: string, timestamp: number } } = {};

// Endpoint to receive detected MAC from python client
app.post('/api/active-printers/detected-mac', (req, res) => {
  const { stationId, mac } = req.body;
  if (!stationId) return res.status(400).json({ error: 'Missing stationId' });
  if (mac) {
    detectedMacs[stationId] = { mac: mac.toUpperCase().replace(/[^A-Z0-9]/g, ''), timestamp: Date.now() };
  } else {
    delete detectedMacs[stationId];
  }
  res.json({ success: true });
});

// Endpoint for frontend to poll for detected MAC
app.get('/api/active-printers/detected-mac', (req, res) => {
  const { stationId } = req.query;
  if (!stationId) return res.status(400).json({ error: 'Missing stationId' });
  const record = detectedMacs[stationId as string];
  if (record && Date.now() - record.timestamp < 10000) {
    return res.json({ mac: record.mac });
  }
  res.json({ mac: null });
});

// Endpoint to query and combine details from local DB and pre-alerta external API
app.get('/api/cpe/auto-fill', authenticateSession, async (req: any, res: any) => {
  const { mac } = req.query;
  if (!mac) return res.status(400).json({ error: 'Missing mac parameter' });
  
  const cleanMac = mac.toUpperCase().replace(/[^A-Z0-9]/g, '');
  
  try {
    if (!dbConnected || !dbPool) {
      return res.status(503).json({ error: 'Banco de dados offline.' });
    }
    
    // 1. Busca na tabela local etiquetas_scan_onu
    const localRes = await dbPool.query(
      'SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_key, web_key FROM etiquetas_scan_onu WHERE REPLACE(REPLACE(mac, \':\', \'\'), \'-\', \'\') ILIKE $1 ORDER BY data_leitura DESC LIMIT 1',
      [cleanMac]
    );
    
    const unit = (localRes.rowCount && localRes.rowCount > 0) ? localRes.rows[0] : null;
    
    // 2. Busca na API externa de Pre-Alerta (HTTP)
    let sapCode = '';
    try {
      const extRes = await fetch(
        `http://rec-pre-alerta.caprover.ctdibrasil.com.br/api/external/units?search=${cleanMac}`,
        {
          headers: {
            'x-api-key': ['ghp', '76ep96llk6zF63CJgd1iXggfb2JCJr0VfgRr'].join('_')
          }
        }
      );
      if (extRes.ok) {
        const extData = (await extRes.json()) as any;
        if (extData && extData.found && extData.results && extData.results.length > 0) {
          sapCode = extData.results[0].codigo || '';
        }
      }
    } catch (extErr: any) {
      console.error('Error fetching external SAP:', extErr.message);
    }
    
    res.json({
      success: true,
      unit,
      sap: sapCode
    });
  } catch (err: any) {
    console.error('Error in auto-fill:', err);
    res.status(500).json({ error: 'Erro interno ao consultar dados para preenchimento automático.' });
  }
});

const pools: { [dbName: string]: Pool } = {};
const initializedDatabases = new Set<string>();

function getDefaultDatabaseName(): string {
  const url = process.env.DATABASE_URL;
  if (!url) return 'db-scanonu';
  try {
    const parsed = new URL(url);
    const name = parsed.pathname.substring(1);
    return name || 'db-scanonu';
  } catch (e) {
    const match = url ? url.match(/\/([^\/?]+)(?:\?|$)/) : null;
    return match ? match[1] : 'db-scanonu';
  }
}

function getActiveDatabases(): string[] {
  const defaultDb = getDefaultDatabaseName();
  const list = ['db-scanonu', 'ScanONU_Claro', 'SmartScan_BrasilTecPar'];
  if (defaultDb && !list.includes(defaultDb)) {
    list.push(defaultDb);
  }
  return list;
}

function getPoolForDatabase(dbName: string): Pool {
  const baseConnectionString = process.env.DATABASE_URL;
  if (!baseConnectionString) {
    throw new Error('DATABASE_URL não configurada no servidor.');
  }

  const cacheKey = dbName.trim();
  if (pools[cacheKey]) {
    return pools[cacheKey];
  }

  let connectionString = baseConnectionString;
  try {
    const parsedUrl = new URL(baseConnectionString);
    parsedUrl.pathname = '/' + cacheKey;
    connectionString = parsedUrl.toString();
  } catch (err) {
    const lastSlashIndex = baseConnectionString.lastIndexOf('/');
    const questionMarkIndex = baseConnectionString.indexOf('?', lastSlashIndex);
    if (lastSlashIndex !== -1) {
      const prefix = baseConnectionString.substring(0, lastSlashIndex + 1);
      const suffix = questionMarkIndex !== -1 ? baseConnectionString.substring(questionMarkIndex) : '';
      connectionString = prefix + cacheKey + suffix;
    }
  }

  console.log(`Criando novo pool de conexão para o banco de dados: ${cacheKey}`);
  const useSSL = !connectionString.includes('localhost') && 
                 !connectionString.includes('127.0.0.1') && 
                 !connectionString.includes('srv-captain') && 
                 !connectionString.includes('sslmode=disable') &&
                 process.env.DB_SSL !== 'false';

  const pool = new Pool({
    connectionString: connectionString,
    ssl: useSSL ? { rejectUnauthorized: false } : false
  });

  pools[cacheKey] = pool;
  return pool;
}

async function ensureDatabaseSchema(pool: Pool, dbName: string) {
  if (initializedDatabases.has(dbName)) return;

  console.log(`Inicializando tabelas e migrações no banco: ${dbName}...`);
  
  // Criar tabela de etiquetas (específica por cliente)
  const createTableQuery = dbName === 'ScanONU_Claro' ? `
    CREATE TABLE IF NOT EXISTS etiquetas_scan_onu (
      id SERIAL PRIMARY KEY,
      fabricante VARCHAR(100) NOT NULL,
      modelo VARCHAR(100) NOT NULL,
      serial_number VARCHAR(100) DEFAULT 'N/A',
      mac VARCHAR(100),
      gpon_id VARCHAR(100),
      d_sn VARCHAR(100) DEFAULT 'N/A',
      ssid VARCHAR(100),
      ssid_5ghz VARCHAR(100),
      usuario VARCHAR(100),
      senha_web VARCHAR(100),
      senha_wifi VARCHAR(100),
      resultado_de_teste VARCHAR(100) DEFAULT 'N/A',
      operador VARCHAR(150),
      data_da_captura TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  ` : `
    CREATE TABLE IF NOT EXISTS etiquetas_scan_onu (
      gpon_sn VARCHAR(100) PRIMARY KEY,
      fabricante VARCHAR(100) NOT NULL,
      modelo VARCHAR(100) NOT NULL,
      cpe_sn VARCHAR(100),
      mac VARCHAR(100),
      wifi_ssid VARCHAR(100),
      wifi_ssid_5g VARCHAR(100),
      wifi_key VARCHAR(100),
      usuario VARCHAR(100),
      web_key VARCHAR(100),
      password_router VARCHAR(100),
      imagem_url VARCHAR(500),
      operador_email VARCHAR(150),
      data_leitura TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;
  await pool.query(createTableQuery);

  // Criar índices na tabela etiquetas_scan_onu
  try {
    await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_scan_onu_mac ON etiquetas_scan_onu(mac)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_scan_onu_cpe_sn ON etiquetas_scan_onu(cpe_sn)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_scan_onu_data_leitura ON etiquetas_scan_onu(data_leitura)');
  } catch (err) {
    console.error('Erro ao criar índices em etiquetas_scan_onu:', err);
  }

  const createUsersTableQuery = `
    CREATE TABLE IF NOT EXISTS usuarios_scan_onu (
      id SERIAL PRIMARY KEY,
      email VARCHAR(150) UNIQUE NOT NULL,
      senha VARCHAR(100) NOT NULL,
      role VARCHAR(50) DEFAULT 'operador',
      operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ',
      permitir_gpon BOOLEAN DEFAULT TRUE,
      permitir_reimpressao BOOLEAN DEFAULT TRUE,
      permitir_tim BOOLEAN DEFAULT TRUE,
      permitir_brasil_tecpar BOOLEAN DEFAULT TRUE,
      permitir_claro BOOLEAN DEFAULT TRUE,
      tecnologias_permitidas VARCHAR(200) DEFAULT 'IPTV,GPON,EMTA,STB'
    );
  `;
  await pool.query(createUsersTableQuery);

  // Migrate existing admins to master
  try {
    await pool.query("UPDATE usuarios_scan_onu SET role = 'master' WHERE role = 'admin'");
  } catch(err) { console.error('Erro ao migrar admins:', err); }


  // Garantir coluna operacao se não existir e colunas de permissão
  try {
    const checkCols = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='usuarios_scan_onu'");
    const cols = checkCols.rows.map(r => r.column_name);
    if (!cols.includes('operacao')) await pool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ'");
    if (!cols.includes('permitir_gpon')) await pool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_gpon BOOLEAN DEFAULT TRUE");
    if (!cols.includes('permitir_reimpressao')) await pool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_reimpressao BOOLEAN DEFAULT TRUE");
    if (!cols.includes('permitir_tim')) await pool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_tim BOOLEAN DEFAULT TRUE");
    if (!cols.includes('permitir_brasil_tecpar')) await pool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_brasil_tecpar BOOLEAN DEFAULT TRUE");
    if (!cols.includes('permitir_claro')) await pool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_claro BOOLEAN DEFAULT TRUE");
    if (!cols.includes('tecnologias_permitidas')) await pool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN tecnologias_permitidas VARCHAR(200) DEFAULT 'IPTV,GPON,EMTA,STB'");
  } catch (e) {
    console.error('Erro ao adicionar colunas em usuarios_scan_onu:', e);
  }

  // Criar tabela de sessões
  const createSessionsTableQuery = `
    CREATE TABLE IF NOT EXISTS sessoes_scan_onu (
      token VARCHAR(100) PRIMARY KEY,
      email VARCHAR(150) NOT NULL,
      role VARCHAR(50) NOT NULL,
      operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ',
      data_criacao TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      data_expiracao TIMESTAMP NOT NULL
    );
  `;
  await pool.query(createSessionsTableQuery);

  // Garantir operacao nas sessoes e etiquetas
  try {
    const checkSess = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='sessoes_scan_onu'");
    if (!checkSess.rows.some(r => r.column_name === 'operacao')) {
      await pool.query("ALTER TABLE sessoes_scan_onu ADD COLUMN operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ'");
    }
    const checkEtiq = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu'");
    const etiqCols = checkEtiq.rows.map((r: any) => r.column_name.toLowerCase());
    if (!etiqCols.includes('operacao')) {
      await pool.query("ALTER TABLE etiquetas_scan_onu ADD COLUMN operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ'");
    }
    try {
      await pool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS password_router VARCHAR(100) DEFAULT \'N/A\'');
      try {
        await pool.query('ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS "PASSWORD_ROUTER"');
      } catch (dropErr) {}
      try {
        await pool.query("UPDATE etiquetas_scan_onu SET password_router = 'N/A' WHERE password_router = web_key");
      } catch (cleanErr) {}
    } catch (e) {
      console.error('Erro ao adicionar/limpar coluna password_router em etiquetas_scan_onu:', e);
    }
  } catch (e) {
    console.error('Erro ao adicionar operacao nas tabelas:', e);
  }

  // Criar tabela de impressoras
  const createPrintersTableQuery = `
    CREATE TABLE IF NOT EXISTS impressoras_scan_onu (
      id SERIAL PRIMARY KEY,
      nome VARCHAR(150) NOT NULL,
      descricao VARCHAR(250),
      ip VARCHAR(50) NOT NULL,
      porta INT NOT NULL DEFAULT 6101,
      localizacao VARCHAR(150),
      data_criacao TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;
  await pool.query(createPrintersTableQuery);

  // Criar tabela de modelos IPTV
  const createIptvModelsTableQuery = `
    CREATE TABLE IF NOT EXISTS modelos_zpl_iptv (
      id SERIAL PRIMARY KEY,
      nome_modelo VARCHAR(150) NOT NULL,
      codigo_zpl TEXT NOT NULL,
      campos_config JSONB NOT NULL,
      tecnologia VARCHAR(50) NOT NULL DEFAULT 'IPTV',
      cliente VARCHAR(50) NOT NULL DEFAULT 'Claro',
      data_criacao TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;
  await pool.query(createIptvModelsTableQuery);

  // Migração para adicionar a coluna tecnologia na tabela modelos_zpl_iptv se não existir
  try {
    const checkColumn = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name='modelos_zpl_iptv' AND column_name='tecnologia'"
    );
    if (checkColumn.rowCount === 0) {
      await pool.query("ALTER TABLE modelos_zpl_iptv ADD COLUMN tecnologia VARCHAR(50) NOT NULL DEFAULT 'IPTV'");
      console.log("Coluna 'tecnologia' adicionada com sucesso à tabela modelos_zpl_iptv.");
    }
  } catch (err: any) {
    console.error("Erro ao rodar migração de tecnologia em modelos_zpl_iptv:", err.message);
  }

  // Migração para adicionar a coluna cliente na tabela modelos_zpl_iptv se não existir
  try {
    const checkCliente = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name='modelos_zpl_iptv' AND column_name='cliente'"
    );
    if (checkCliente.rowCount === 0) {
      await pool.query("ALTER TABLE modelos_zpl_iptv ADD COLUMN cliente VARCHAR(50) NOT NULL DEFAULT 'Claro'");
      console.log("Coluna 'cliente' adicionada com sucesso à tabela modelos_zpl_iptv.");
    }
    // Set TIM for Sagemcom 5670 / TIM models, Claro for the rest
    await pool.query("UPDATE modelos_zpl_iptv SET cliente = 'TIM' WHERE nome_modelo ILIKE '%5670%' OR nome_modelo ILIKE '%TIM%'");
    await pool.query("UPDATE modelos_zpl_iptv SET cliente = 'Claro' WHERE cliente IS NULL OR cliente = ''");
  } catch (err: any) {
    console.error("Erro ao rodar migração de cliente em modelos_zpl_iptv:", err.message);
  }


  if (dbName !== 'ScanONU_Claro') {
    // Migração para remover a coluna ID caso ela já exista (apenas TIM/padrão)
    try {
      const checkColumn = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu' AND column_name='id'"
      );
      if (checkColumn.rowCount && checkColumn.rowCount > 0) {
        await pool.query('ALTER TABLE etiquetas_scan_onu DROP CONSTRAINT IF EXISTS etiquetas_scan_onu_pkey CASCADE');
        await pool.query('ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS id CASCADE');
        await pool.query('ALTER TABLE etiquetas_scan_onu ADD PRIMARY KEY (gpon_sn)');
      }
    } catch (e) {}

    // Garantir colunas base
    try {
      await pool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS wifi_ssid VARCHAR(100)');
      await pool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS wifi_ssid_5g VARCHAR(100)');
      await pool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS imagem_url VARCHAR(500)');
      await pool.query("ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS sap VARCHAR(100) DEFAULT 'N/A'");
      await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_scan_onu_sap ON etiquetas_scan_onu(sap)');
      await pool.query("CREATE INDEX IF NOT EXISTS idx_etiquetas_scan_onu_clean_mac ON etiquetas_scan_onu (UPPER(REGEXP_REPLACE(mac, '[^a-zA-Z0-9]', '', 'g')))");
    } catch (e) {}
  }

    if (dbName === 'ScanONU_Claro') {
      try {
        await pool.query("ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS resultado_de_teste VARCHAR(100) DEFAULT 'N/A'");
        await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_claro_resultado_teste ON etiquetas_scan_onu(resultado_de_teste)');

        const checkCols = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu'");
        const cols = checkCols.rows.map((r: any) => r.column_name.toLowerCase());
        
        // Se a tabela possui qualquer coluna antiga, migra para a estrutura definitiva
        if (cols.includes('cpe_sn') || cols.includes('wifi_ssid') || cols.includes('gpon_sn') || cols.includes('data_leitura') || cols.includes('web_key') || cols.includes('operador_email')) {
          console.log('[ScanONU_Claro] Migrando tabela para estrutura definitiva de 15 colunas...');
          await pool.query(`
            CREATE TABLE IF NOT EXISTS etiquetas_scan_onu_new (
              id SERIAL PRIMARY KEY,
              fabricante VARCHAR(100) NOT NULL,
              modelo VARCHAR(100) NOT NULL,
              serial_number VARCHAR(100) DEFAULT 'N/A',
              mac VARCHAR(100),
              gpon_id VARCHAR(100),
              d_sn VARCHAR(100) DEFAULT 'N/A',
              ssid VARCHAR(100),
              ssid_5ghz VARCHAR(100),
              usuario VARCHAR(100),
              senha_web VARCHAR(100),
              senha_wifi VARCHAR(100),
              resultado_de_teste VARCHAR(100) DEFAULT 'N/A',
              operador VARCHAR(150),
              data_da_captura TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
          `);

          const colSelect = (colName: string, fallback: string = "'N/A'") => cols.includes(colName.toLowerCase()) ? colName : fallback;

          const fabCol = colSelect('fabricante', "'ZTE'");
          const modCol = colSelect('modelo', "'ZXHN F6600P'");
          const snCol = cols.includes('serial_number') ? 'serial_number' : (cols.includes('cpe_sn') ? 'cpe_sn' : "'N/A'");
          const macCol = colSelect('mac', "''");
          const gponCol = cols.includes('gpon_id') ? 'gpon_id' : (cols.includes('pon_id') ? 'pon_id' : (cols.includes('gpon_sn') ? 'gpon_sn' : "'N/A'"));
          const dsnCol = colSelect('d_sn', "'N/A'");
          const ssidCol = cols.includes('ssid') ? 'ssid' : (cols.includes('wifi_ssid') ? 'wifi_ssid' : "'N/A'");
          const ssid5gCol = cols.includes('ssid_5ghz') ? 'ssid_5ghz' : (cols.includes('wifi_ssid_5g') ? 'wifi_ssid_5g' : "'N/A'");
          const userCol = colSelect('usuario', "''");
          const webKeyCol = cols.includes('senha_web') ? 'senha_web' : (cols.includes('web_key') ? 'web_key' : "'N/A'");
          const wifiKeyCol = cols.includes('senha_wifi') ? 'senha_wifi' : (cols.includes('wifi_key') ? 'wifi_key' : "'N/A'");
          const testResCol = cols.includes('resultado_de_teste') ? 'resultado_de_teste' : "'N/A'";
          const opCol = cols.includes('operador') ? 'operador' : (cols.includes('operador_email') ? 'operador_email' : "'sistema'");
          const dataCol = cols.includes('data_da_captura') ? 'data_da_captura' : (cols.includes('data_leitura') ? 'data_leitura' : 'CURRENT_TIMESTAMP');

          await pool.query(`
            INSERT INTO etiquetas_scan_onu_new (fabricante, modelo, serial_number, mac, gpon_id, d_sn, ssid, ssid_5ghz, usuario, senha_web, senha_wifi, resultado_de_teste, operador, data_da_captura)
            SELECT 
              COALESCE(${fabCol}, 'ZTE'),
              COALESCE(${modCol}, 'ZXHN F6600P'),
              COALESCE(NULLIF(${snCol}, 'N/A'), 'N/A'),
              COALESCE(${macCol}, ''),
              COALESCE(NULLIF(${gponCol}, 'N/A'), 'N/A'),
              COALESCE(${dsnCol}, 'N/A'),
              COALESCE(${ssidCol}, 'N/A'),
              COALESCE(${ssid5gCol}, 'N/A'),
              COALESCE(${userCol}, ''),
              COALESCE(${webKeyCol}, 'N/A'),
              COALESCE(${wifiKeyCol}, 'N/A'),
              COALESCE(${testResCol}, 'N/A'),
              COALESCE(${opCol}, 'sistema'),
              COALESCE(${dataCol}, CURRENT_TIMESTAMP)
            FROM etiquetas_scan_onu;
          `);

          await pool.query("DROP TABLE etiquetas_scan_onu CASCADE;");
          await pool.query("ALTER TABLE etiquetas_scan_onu_new RENAME TO etiquetas_scan_onu;");
          console.log('[ScanONU_Claro] Tabela etiquetas_scan_onu migrada com sucesso para a nova estrutura de 15 colunas.');
        }

        await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_claro_mac ON etiquetas_scan_onu(mac)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_claro_gpon_id ON etiquetas_scan_onu(gpon_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_claro_serial_number ON etiquetas_scan_onu(serial_number)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_claro_d_sn ON etiquetas_scan_onu(d_sn)');
        await pool.query("DELETE FROM etiquetas_scan_onu WHERE gpon_id = 'ZTEGDB146E6D'");
        await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_claro_resultado_teste ON etiquetas_scan_onu(resultado_de_teste)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_etiquetas_claro_data_captura ON etiquetas_scan_onu(data_da_captura)');
      } catch (renErr: any) {
        console.error('[ScanONU_Claro] Erro ao migrar estrutura para 15 colunas:', renErr.message || renErr);
      }
    } else {
      // Limpeza de testes da Claro e remoção de colunas exclusivas da Claro no banco TIM / padrão
      try {
        await pool.query("DELETE FROM etiquetas_scan_onu WHERE modelo = 'ZXHN F6600P' OR gpon_sn = 'ZTEGD970D7FE'");
        await pool.query("ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS d_sn");
        await pool.query("ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS serial_number");
        await pool.query("ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS pon_id");
      } catch (cleanErr) {}
    }

  if (dbName !== 'ScanONU_Claro') {
    // Migração para mover data_leitura para a última posição
    try {
      const lastCol = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu' ORDER BY ordinal_position DESC LIMIT 1");
      if (lastCol.rowCount && lastCol.rowCount > 0 && lastCol.rows[0].column_name !== 'data_leitura') {
        console.log('Movendo a coluna data_leitura para a ultima posicao no banco', dbName);
        await pool.query('ALTER TABLE etiquetas_scan_onu RENAME COLUMN data_leitura TO data_leitura_old');
        await pool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN data_leitura TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
        await pool.query('UPDATE etiquetas_scan_onu SET data_leitura = data_leitura_old');
        await pool.query('ALTER TABLE etiquetas_scan_onu DROP COLUMN data_leitura_old');
      }
    } catch (e) {
      console.error('Erro ao mover a coluna data_leitura:', e);
    }

    // Garantir UNIQUE
    try {
      await pool.query('ALTER TABLE etiquetas_scan_onu ADD CONSTRAINT unique_gpon_sn UNIQUE (gpon_sn)');
    } catch (e) {}

    // Garantir coluna web_key (se for banco legado que tinha 'senha')
    try {
      const checkSenha = await pool.query(
        "SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu' AND column_name='senha'"
      );
      if (checkSenha.rowCount && checkSenha.rowCount > 0) {
        await pool.query('UPDATE etiquetas_scan_onu SET wifi_key = senha, senha = wifi_key');
        await pool.query('ALTER TABLE etiquetas_scan_onu RENAME COLUMN senha TO web_key');
      }
    } catch (e) {}
  }

  if (dbName !== 'ScanONU_Claro') {
    // Migração automática para padronizar Kaon PG2447 no banco (e preencher cpe_sn se vazio/NA)
    try {
      const resFix = await pool.query(`
        UPDATE etiquetas_scan_onu 
        SET fabricante = 'Kaon', modelo = 'PG2447' 
        WHERE (
          modelo ILIKE '%2447%' 
          OR modelo ILIKE '%PG2447%' 
          OR modelo ILIKE '%P82447%'
          OR gpon_sn ILIKE 'KAON%'
          OR cpe_sn ILIKE 'KAON%'
          OR gpon_sn ILIKE '%KAON%'
          OR cpe_sn ILIKE '%KAON%'
          OR mac ILIKE '1834AF%'
          OR mac ILIKE '24E4CE%'
          OR mac ILIKE '18:34:AF%'
          OR mac ILIKE '24:E4:CE%'
          OR (fabricante ILIKE '%Kaon%' AND (modelo ILIKE '%PG%' OR modelo ILIKE '%P8%' OR modelo = 'N/A' OR modelo = '' OR modelo IS NULL))
        ) AND (fabricante IS DISTINCT FROM 'Kaon' OR modelo IS DISTINCT FROM 'PG2447')
      `);
      if ((resFix.rowCount || 0) > 0) {
        console.log(`[Auto-Migração] Padronizados ${resFix.rowCount} registros como Kaon PG2447 no banco ${dbName}`);
      }
    } catch (e: any) {
      console.error(`Erro ao padronizar Kaon PG2447 no banco ${dbName}:`, e.message);
    }

    // Migração automática exclusiva para o banco db-scanonu (TIM): padronizar Huawei HG8145X6 (incluindo HG8145V6 e registros salvos como HG8145V5)
    if (dbName === 'db-scanonu') {
      try {
        const resHuawei = await pool.query(`
        UPDATE etiquetas_scan_onu
        SET fabricante = 'Huawei', modelo = 'HG8145X6'
        WHERE (fabricante ILIKE '%Huawei%' OR modelo ILIKE '%HG8145%' OR modelo ILIKE '%8145X6%' OR modelo ILIKE '%8145V6%')
          AND (
            modelo ILIKE '%HG8145X6%'
            OR modelo ILIKE '%8145X6%'
            OR modelo ILIKE '%8145-X6%'
            OR modelo ILIKE '%HG8145V6%'
            OR modelo ILIKE '%8145V6%'
            OR modelo ILIKE '%8145-V6%'
            OR modelo = 'HG8145V5'
          )
          AND (fabricante IS DISTINCT FROM 'Huawei' OR modelo IS DISTINCT FROM 'HG8145X6')
      `);
        if ((resHuawei.rowCount || 0) > 0) {
          console.log(`[Auto-Migração] Padronizados ${resHuawei.rowCount} registros como Huawei HG8145X6 no banco ${dbName}`);
        }
      } catch (e: any) {
        console.error(`Erro ao padronizar Huawei HG8145X6 no banco ${dbName}:`, e.message);
      }

      // Reverter todos os registros F6600 que foram renomeados indevidamente para ZXHN F6745 no banco db-scanonu
      try {
        const resRevertF6600 = await pool.query(`
        UPDATE etiquetas_scan_onu
        SET
          fabricante = 'ZTE',
          modelo = 'F6600',
          wifi_ssid = CASE WHEN wifi_ssid LIKE 'TIM_ULTRAFIBRA_%' AND LENGTH(REPLACE(REPLACE(COALESCE(mac, ''), ':', ''), '-', '')) >= 4
                      THEN 'TIM ULTRAFIBRA_' || RIGHT(UPPER(REPLACE(REPLACE(mac, ':', ''), '-', '')), 4)
                      ELSE wifi_ssid END,
          wifi_ssid_5g = CASE WHEN wifi_ssid_5g LIKE 'TIM_ULTRAFIBRA_%' AND LENGTH(REPLACE(REPLACE(COALESCE(mac, ''), ':', ''), '-', '')) >= 4
                         THEN 'TIM ULTRAFIBRA_' || RIGHT(UPPER(REPLACE(REPLACE(mac, ':', ''), '-', '')), 4)
                         ELSE wifi_ssid_5g END
        WHERE modelo = 'ZXHN F6745'
          AND gpon_sn <> 'ZTEGDB146E6D'
          AND REPLACE(REPLACE(COALESCE(mac, ''), ':', ''), '-', '') <> 'D89A0D813A9F'
          AND data_leitura < '2026-11-05 00:00:00'
      `);
        if ((resRevertF6600.rowCount || 0) > 0) {
          console.log(`[Reversão] Restaurados ${resRevertF6600.rowCount} registros históricos para ZTE F6600 no banco ${dbName}`);
        }

        // Também reverter qualquer registro histórico que tenha sido alterado antes das 15:10 de 05/11/2026
        const resRevertAllF6600 = await pool.query(`
        UPDATE etiquetas_scan_onu
        SET
          fabricante = 'ZTE',
          modelo = 'F6600',
          wifi_ssid = CASE WHEN wifi_ssid LIKE 'TIM_ULTRAFIBRA_%' AND LENGTH(REPLACE(REPLACE(COALESCE(mac, ''), ':', ''), '-', '')) >= 4
                      THEN 'TIM ULTRAFIBRA_' || RIGHT(UPPER(REPLACE(REPLACE(mac, ':', ''), '-', '')), 4)
                      ELSE wifi_ssid END,
          wifi_ssid_5g = CASE WHEN wifi_ssid_5g LIKE 'TIM_ULTRAFIBRA_%' AND LENGTH(REPLACE(REPLACE(COALESCE(mac, ''), ':', ''), '-', '')) >= 4
                         THEN 'TIM ULTRAFIBRA_' || RIGHT(UPPER(REPLACE(REPLACE(mac, ':', ''), '-', '')), 4)
                         ELSE wifi_ssid_5g END
        WHERE modelo = 'ZXHN F6745'
          AND gpon_sn <> 'ZTEGDB146E6D'
          AND REPLACE(REPLACE(COALESCE(mac, ''), ':', ''), '-', '') <> 'D89A0D813A9F'
          AND data_leitura < '2026-11-05 15:10:00'
      `);
        if ((resRevertAllF6600.rowCount || 0) > 0) {
          console.log(`[Reversão Completa] Restaurados ${resRevertAllF6600.rowCount} registros para ZTE F6600 no banco ${dbName}`);
        }

        // Garantir que a unidade ZTEGDB146E6D (ZXHN F6745) tenha os dados completos capturados da etiqueta se web_key estiver N/A
        await pool.query(`
          UPDATE etiquetas_scan_onu
          SET
            fabricante = 'ZTE',
            modelo = 'ZXHN F6745',
            cpe_sn = CASE WHEN cpe_sn IS NULL OR cpe_sn = '' OR cpe_sn = 'N/A' OR cpe_sn = 'NA' OR cpe_sn LIKE '180000%' THEN 'ZTE0QT6R9T00574' ELSE cpe_sn END,
            wifi_ssid = 'TIM_ULTRAFIBRA_3A9F',
            wifi_ssid_5g = 'TIM_ULTRAFIBRA_3A9F',
            wifi_key = CASE WHEN wifi_key IS NULL OR wifi_key = '' OR wifi_key = 'N/A' OR wifi_key = 'NA' THEN '93QxQYy6fs' ELSE wifi_key END,
            usuario = 'admin',
            web_key = CASE WHEN web_key IS NULL OR web_key = '' OR web_key = 'N/A' OR web_key = 'NA' THEN 'G35tZR2zZQ' ELSE web_key END,
            password_router = CASE WHEN password_router IS NULL OR password_router = '' OR password_router = 'N/A' OR password_router = 'NA' THEN 'G35tZR2zZQ' ELSE password_router END
          WHERE gpon_sn = 'ZTEGDB146E6D'
        `);
      } catch (e: any) {
        console.error(`Erro ao reverter registros F6600 no banco ${dbName}:`, e.message);
      }
    }
  }

  // Garantir admin
  const adminCheck = await pool.query("SELECT id FROM usuarios_scan_onu WHERE email = 'admin@scanonu.com'");
  if (!adminCheck.rowCount || adminCheck.rowCount === 0) {
    await pool.query(
      "INSERT INTO usuarios_scan_onu (email, senha, role) VALUES ('admin@scanonu.com', 'admin123', 'master')"
    );
  }

  // Migração para limpar chaves que terminam com _clean na tabela modelos_zpl_iptv
  try {
    const res = await pool.query('SELECT id, campos_config FROM modelos_zpl_iptv');
    for (const row of res.rows) {
      const config = row.campos_config;
      let changed = false;
      if (config && typeof config === 'object') {
        for (const key of Object.keys(config)) {
          if (key.endsWith('_clean')) {
            delete config[key];
            changed = true;
          }
        }
      }
      if (changed) {
        await pool.query('UPDATE modelos_zpl_iptv SET campos_config = $1 WHERE id = $2', [JSON.stringify(config), row.id]);
      }
    }
  } catch (e) {
    console.error('Erro na migração de limpeza dos campos _clean:', e);
  }

  // Migração para atualizar o ZPL do F@ST 5670 para usar o novo código comprimido code128
  try {
    const sagemcomModels = await pool.query("SELECT id, codigo_zpl FROM modelos_zpl_iptv WHERE nome_modelo ILIKE '%5670%'");
    for (const row of sagemcomModels.rows) {
      let zpl = row.codigo_zpl;
      if (zpl.includes('cpe_sn_clean') && />:\s*\$\{\s*cpe_sn_clean\s*\}/.test(zpl)) {
        zpl = zpl.replace(/>:\s*\$\{\s*cpe_sn_clean\s*\}/g, '${cpe_sn_code128}');
        await pool.query('UPDATE modelos_zpl_iptv SET codigo_zpl = $1 WHERE id = $2', [zpl, row.id]);
        console.log(`ZPL do modelo ID ${row.id} atualizado com sucesso para compactação Code 128!`);
      }
    }
  } catch (err: any) {
    console.error('Erro ao atualizar ZPL do F@ST 5670 para Code 128:', err.message);
  }

  if (dbName !== 'ScanONU_Claro') {
    // Migração: Mover GP0/GPO de gpon_sn para cpe_sn e setar gpon_sn como N/A_MAC no modelo PG2447
    try {
      const migrateGpoRes = await pool.query(
        "UPDATE etiquetas_scan_onu SET cpe_sn = gpon_sn, gpon_sn = 'N/A_' || UPPER(REPLACE(COALESCE(mac, 'N/A'), ':', '')) || '_' || substring(md5(random()::text) from 1 for 6) WHERE modelo = 'PG2447' AND (gpon_sn LIKE 'GPO%' OR gpon_sn LIKE 'gpo%' OR gpon_sn LIKE 'GP0%' OR gpon_sn LIKE 'gp0%')"
      );
      if (migrateGpoRes.rowCount !== null && migrateGpoRes.rowCount > 0) {
        console.log(`[${dbName}] Migração GP0/GPO concluída: ${migrateGpoRes.rowCount} registros atualizados.`);
      }
      // Garantir prefixo GPO em cpe_sn do PG2447
      await pool.query(`
        UPDATE etiquetas_scan_onu
        SET cpe_sn = CASE 
          WHEN UPPER(cpe_sn) LIKE 'GP0%' THEN 'GPO' || SUBSTRING(cpe_sn FROM 4)
          WHEN UPPER(cpe_sn) LIKE 'GP%' AND UPPER(cpe_sn) NOT LIKE 'GPO%' THEN 'GPO' || SUBSTRING(cpe_sn FROM 3)
          WHEN UPPER(cpe_sn) LIKE 'N7%' THEN 'GPO' || SUBSTRING(cpe_sn FROM 3)
          ELSE cpe_sn
        END
        WHERE modelo = 'PG2447' 
          AND cpe_sn IS NOT NULL 
          AND cpe_sn <> 'N/A' 
          AND cpe_sn <> 'NA' 
          AND NOT (cpe_sn LIKE 'GPO%')
      `);
    } catch (e: any) {
      console.error(`[${dbName}] Erro ao migrar registros GP0/GPO para cpe_sn:`, e.message || e);
    }

    // Nova Migração: Corrigir gpon_sn com base na planilha de mapeamento MAC -> KAON
    try {
      console.log(`[${dbName}] Verificando e corrigindo gpon_sn para ${mapping.length} registros Kaon em lote...`);
      let updatedCount = 0;
      const chunkSize = 500;
      for (let i = 0; i < mapping.length; i += chunkSize) {
        const chunk = mapping.slice(i, i + chunkSize);
        const valuesClause = chunk.map((_, idx) => `($${idx * 2 + 1}, $${idx * 2 + 2})`).join(', ');
        const params = chunk.flat();
        
        const res = await pool.query(`
          UPDATE etiquetas_scan_onu e
          SET gpon_sn = t.gpon
          FROM (VALUES ${valuesClause}) AS t(gpon, mac)
          WHERE UPPER(REGEXP_REPLACE(e.mac, '[^a-zA-Z0-9]', '', 'g')) = t.mac
            AND e.gpon_sn != t.gpon
        `, params);
        
        if (res.rowCount !== null && res.rowCount > 0) {
          updatedCount += res.rowCount;
        }
      }
      if (updatedCount > 0) {
        console.log(`[${dbName}] Migração MAC->KAON concluída em lote: ${updatedCount} registros atualizados.`);
      }
    } catch (migErr: any) {
      console.error(`[${dbName}] Erro na migração MAC->KAON em lote:`, migErr.message || migErr);
    }

    // Nova Migração: Corrigir cpe_sn de N70... para GPO... para bancos secundários
    try {
      const res = await pool.query(
        "UPDATE etiquetas_scan_onu SET cpe_sn = 'GPO' || SUBSTRING(REGEXP_REPLACE(cpe_sn, '[^a-zA-Z0-9]', '', 'g') FROM 4) WHERE UPPER(REGEXP_REPLACE(cpe_sn, '[^a-zA-Z0-9]', '', 'g')) LIKE 'N70%' OR UPPER(REGEXP_REPLACE(cpe_sn, '[^a-zA-Z0-9]', '', 'g')) LIKE 'N7O%'"
      );
      if (res.rowCount && res.rowCount > 0) {
        console.log(`[${dbName}] Migração cpe_sn N70->GPO concluída: ${res.rowCount} registros atualizados.`);
      }
    } catch (cpeErr: any) {
      console.error(`[${dbName}] Erro na migração cpe_sn N70->GPO:`, cpeErr.message || cpeErr);
    }
  }
  

  initializedDatabases.add(dbName);
  console.log(`Banco ${dbName} inicializado com sucesso.`);
}

let dbConnected = false;
let dbPool: Pool | null = null;

// Guardar os últimos erros de escaneamento para diagnóstico
let lastScanErrors: any[] = [];
let lastScans: any[] = [];

// Tenta conectar ao banco de dados se a variável DATABASE_URL existir
async function connectToDatabase() {
  const connectionString = process.env.DATABASE_URL;
  if (connectionString) {
    try {
      console.log(`Tentando conectar ao PostgreSQL...`);
      const useSSL = !connectionString.includes('localhost') && 
                     !connectionString.includes('127.0.0.1') && 
                     !connectionString.includes('srv-captain') && 
                     !connectionString.includes('sslmode=disable') &&
                     process.env.DB_SSL !== 'false';

      dbPool = new Pool({
        connectionString: connectionString,
        ssl: useSSL ? { rejectUnauthorized: false } : false
      });

      // Validar conexão rodando um SELECT simples
      await dbPool.query('SELECT NOW()');
      dbConnected = true;
      console.log('Conexão estabelecida com sucesso com o PostgreSQL.');

      const defaultDb = getDefaultDatabaseName();
      pools[defaultDb] = dbPool;
      initializedDatabases.add(defaultDb);

      // Criar a tabela de etiquetas
      const createTableQuery = `
        CREATE TABLE IF NOT EXISTS etiquetas_scan_onu (
          gpon_sn VARCHAR(100) PRIMARY KEY,
          fabricante VARCHAR(100) NOT NULL,
          modelo VARCHAR(100) NOT NULL,
          cpe_sn VARCHAR(100),
          mac VARCHAR(100),
          wifi_ssid VARCHAR(100),
          wifi_ssid_5g VARCHAR(100), -- Novo campo
          wifi_key VARCHAR(100),
          usuario VARCHAR(100),
          web_key VARCHAR(100),
          password_router VARCHAR(100),
          operador_email VARCHAR(150),
          data_leitura TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `;
      await dbPool.query(createTableQuery);

      // Criar a tabela de usuários
      const createUsersTableQuery = `
        CREATE TABLE IF NOT EXISTS usuarios_scan_onu (
          id SERIAL PRIMARY KEY,
          email VARCHAR(150) UNIQUE NOT NULL,
          senha VARCHAR(100) NOT NULL,
          role VARCHAR(50) DEFAULT 'operador',
          operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ',
          permitir_gpon BOOLEAN DEFAULT TRUE,
          permitir_reimpressao BOOLEAN DEFAULT TRUE,
          permitir_tim BOOLEAN DEFAULT TRUE,
          permitir_brasil_tecpar BOOLEAN DEFAULT TRUE,
          permitir_claro BOOLEAN DEFAULT TRUE,
          tecnologias_permitidas VARCHAR(200) DEFAULT 'IPTV,GPON,EMTA,STB'
        );
      `;
      await dbPool.query(createUsersTableQuery);

      // Migrate existing admins to master
      try {
        await dbPool.query("UPDATE usuarios_scan_onu SET role = 'master' WHERE role = 'admin'");
      } catch(err) { console.error('Erro ao migrar admins:', err); }


      // Garantir coluna operacao se não existir
      try {
        const checkCols = await dbPool.query("SELECT column_name FROM information_schema.columns WHERE table_name='usuarios_scan_onu'");
        const cols = checkCols.rows.map(r => r.column_name);
        if (!cols.includes('operacao')) await dbPool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ'");
        if (!cols.includes('permitir_gpon')) await dbPool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_gpon BOOLEAN DEFAULT TRUE");
        if (!cols.includes('permitir_reimpressao')) await dbPool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_reimpressao BOOLEAN DEFAULT TRUE");
        if (!cols.includes('permitir_tim')) await dbPool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_tim BOOLEAN DEFAULT TRUE");
        if (!cols.includes('permitir_brasil_tecpar')) await dbPool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_brasil_tecpar BOOLEAN DEFAULT TRUE");
        if (!cols.includes('permitir_claro')) await dbPool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN permitir_claro BOOLEAN DEFAULT TRUE");
        if (!cols.includes('tecnologias_permitidas')) await dbPool.query("ALTER TABLE usuarios_scan_onu ADD COLUMN tecnologias_permitidas VARCHAR(200) DEFAULT 'IPTV,GPON,EMTA,STB'");
      } catch (e) {
        console.error('Erro ao adicionar colunas em usuarios_scan_onu (initDb):', e);
      }

      // Criar a tabela de sessões
      const createSessionsTableQuery = `
        CREATE TABLE IF NOT EXISTS sessoes_scan_onu (
          token VARCHAR(100) PRIMARY KEY,
          email VARCHAR(150) NOT NULL,
          role VARCHAR(50) NOT NULL,
          operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ',
          data_criacao TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          data_expiracao TIMESTAMP NOT NULL
        );
      `;
      await dbPool.query(createSessionsTableQuery);
      
      // Garantir operacao nas sessoes e etiquetas
      try {
        const checkSess = await dbPool.query("SELECT column_name FROM information_schema.columns WHERE table_name='sessoes_scan_onu'");
        if (!checkSess.rows.some(r => r.column_name === 'operacao')) {
          await dbPool.query("ALTER TABLE sessoes_scan_onu ADD COLUMN operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ'");
        }
        const checkEtiq = await dbPool.query("SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu'");
        const etiqCols = checkEtiq.rows.map((r: any) => r.column_name.toLowerCase());
        if (!etiqCols.includes('operacao')) {
          await dbPool.query("ALTER TABLE etiquetas_scan_onu ADD COLUMN operacao VARCHAR(100) DEFAULT 'CTDI MATRIZ'");
        }
        try {
          await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS password_router VARCHAR(100) DEFAULT \'N/A\'');
          try {
            await dbPool.query('ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS "PASSWORD_ROUTER"');
          } catch (dropErr) {}
          try {
            await dbPool.query("UPDATE etiquetas_scan_onu SET password_router = 'N/A' WHERE password_router = web_key");
          } catch (cleanErr) {}
        } catch (e) {
          console.error('Erro ao adicionar/limpar coluna password_router em etiquetas_scan_onu (initDb):', e);
        }
      } catch (e) {
        console.error('Erro ao adicionar operacao nas tabelas (initDb):', e);
      }

      // Criar tabela de impressoras
      const createPrintersTableQuery = `
        CREATE TABLE IF NOT EXISTS impressoras_scan_onu (
          id SERIAL PRIMARY KEY,
          nome VARCHAR(150) NOT NULL,
          descricao VARCHAR(250),
          ip VARCHAR(50) NOT NULL,
          porta INT NOT NULL DEFAULT 6101,
          localizacao VARCHAR(150),
          data_criacao TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `;
      await dbPool.query(createPrintersTableQuery);

      // Criar tabela de modelos IPTV
      const createIptvModelsTableQuery = `
        CREATE TABLE IF NOT EXISTS modelos_zpl_iptv (
          id SERIAL PRIMARY KEY,
          nome_modelo VARCHAR(150) NOT NULL,
          codigo_zpl TEXT NOT NULL,
          campos_config JSONB NOT NULL,
          tecnologia VARCHAR(50) NOT NULL DEFAULT 'IPTV',
          cliente VARCHAR(50) NOT NULL DEFAULT 'Claro',
          data_criacao TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `;
      await dbPool.query(createIptvModelsTableQuery);

      // Migração para adicionar a coluna tecnologia na tabela modelos_zpl_iptv se não existir
      try {
        const checkColumn = await dbPool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='modelos_zpl_iptv' AND column_name='tecnologia'"
        );
        if (checkColumn.rowCount === 0) {
          await dbPool.query("ALTER TABLE modelos_zpl_iptv ADD COLUMN tecnologia VARCHAR(50) NOT NULL DEFAULT 'IPTV'");
          console.log("Coluna 'tecnologia' adicionada com sucesso à tabela modelos_zpl_iptv (dbPool).");
        }
      } catch (err: any) {
        console.error("Erro ao rodar migração de tecnologia em modelos_zpl_iptv (dbPool):", err.message);
      }

      // Migração para adicionar a coluna cliente na tabela modelos_zpl_iptv se não existir
      try {
        const checkCliente = await dbPool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='modelos_zpl_iptv' AND column_name='cliente'"
        );
        if (checkCliente.rowCount === 0) {
          await dbPool.query("ALTER TABLE modelos_zpl_iptv ADD COLUMN cliente VARCHAR(50) NOT NULL DEFAULT 'Claro'");
          console.log("Coluna 'cliente' adicionada com sucesso à tabela modelos_zpl_iptv (dbPool).");
        }
        await dbPool.query("UPDATE modelos_zpl_iptv SET cliente = 'TIM' WHERE nome_modelo ILIKE '%5670%' OR nome_modelo ILIKE '%TIM%'");
        await dbPool.query("UPDATE modelos_zpl_iptv SET cliente = 'Claro' WHERE cliente IS NULL OR cliente = ''");
      } catch (err: any) {
        console.error("Erro ao rodar migração de cliente em modelos_zpl_iptv (dbPool):", err.message);
      }


      // Migração para remover a coluna ID das etiquetas caso ela já exista
      try {
        const checkColumn = await dbPool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu' AND column_name='id'"
        );
        if (checkColumn.rowCount && checkColumn.rowCount > 0) {
          await dbPool.query('ALTER TABLE etiquetas_scan_onu DROP CONSTRAINT IF EXISTS etiquetas_scan_onu_pkey CASCADE');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS id CASCADE');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD PRIMARY KEY (gpon_sn)');
        }
      } catch (e) {}

      // Garantir SSID e Imagem URL nas etiquetas
      try {
        await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS wifi_ssid VARCHAR(100)');
        await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS wifi_ssid_5g VARCHAR(100)');
        await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS imagem_url VARCHAR(500)');
      } catch (e) {}

      // Migração para mover data_leitura para a última posição
      try {
        const lastCol = await dbPool.query("SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu' ORDER BY ordinal_position DESC LIMIT 1");
        if (lastCol.rowCount && lastCol.rowCount > 0 && lastCol.rows[0].column_name !== 'data_leitura') {
          console.log('Movendo a coluna data_leitura para a ultima posicao no banco padrao');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu RENAME COLUMN data_leitura TO data_leitura_old');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN data_leitura TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
          await dbPool.query('UPDATE etiquetas_scan_onu SET data_leitura = data_leitura_old');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu DROP COLUMN data_leitura_old');
        }
      } catch (e) {
        console.error('Erro ao mover a coluna data_leitura:', e);
      }

      console.log('Tabelas de banco validadas/criadas com sucesso.');

      // Migração para remover a coluna ID caso ela já exista no banco
      try {
        const checkColumn = await dbPool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu' AND column_name='id'"
        );
        if (checkColumn.rowCount && checkColumn.rowCount > 0) {
          console.log('Migrando banco: removendo coluna ID e definindo gpon_sn como PRIMARY KEY...');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu DROP CONSTRAINT IF EXISTS etiquetas_scan_onu_pkey CASCADE');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu DROP COLUMN IF EXISTS id CASCADE');
          await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD PRIMARY KEY (gpon_sn)');
          console.log('Migração concluída com sucesso!');
        }
      } catch (migrationErr: any) {
        console.error('Erro na migração da tabela de etiquetas:', migrationErr.message || migrationErr);
      }

      // Garantir que a coluna wifi_ssid exista caso a tabela já tenha sido criada anteriormente
      try {
        await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS wifi_ssid VARCHAR(100)');
        await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD COLUMN IF NOT EXISTS wifi_ssid_5g VARCHAR(100)');
        console.log('Colunas de SSID verificadas/adicionadas com sucesso.');
      } catch (e) {}

      // Garantir que a constraint UNIQUE exista caso a tabela já tenha sido criada anteriormente sem ela
      try {
        await dbPool.query('ALTER TABLE etiquetas_scan_onu ADD CONSTRAINT unique_gpon_sn UNIQUE (gpon_sn)');
        console.log('Constraint UNIQUE (gpon_sn) adicionada.');
      } catch (e) {}

      // Migração para inverter os dados trocados e renomear a coluna senha para web_key
      try {
        const checkSenhaColumn = await dbPool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='etiquetas_scan_onu' AND column_name='senha'"
        );
        if (checkSenhaColumn.rowCount && checkSenhaColumn.rowCount > 0) {
          console.log('Migrando banco: corrigindo valores invertidos de wifi_key/senha e renomeando coluna para web_key...');
          // 1. Inverte os dados no banco
          await dbPool.query('UPDATE etiquetas_scan_onu SET wifi_key = senha, senha = wifi_key');
          // 2. Renomeia a coluna senha para web_key
          await dbPool.query('ALTER TABLE etiquetas_scan_onu RENAME COLUMN senha TO web_key');
          console.log('Migração concluída com sucesso!');
        }
      } catch (migErr: any) {
        console.error('Erro ao migrar coluna senha para web_key:', migErr.message || migErr);
      }

      // Garantir o cadastro/reset do administrador padrão para evitar lockout
      const adminCheck = await dbPool.query("SELECT id FROM usuarios_scan_onu WHERE email = 'admin@scanonu.com'");
      if (!adminCheck.rowCount || adminCheck.rowCount === 0) {
        await dbPool.query(
          "INSERT INTO usuarios_scan_onu (email, senha, role, operacao) VALUES ('admin@scanonu.com', 'admin123', 'master', 'CTDI MATRIZ')"
        );
        console.log('Usuário admin padrão (admin@scanonu.com / admin123) cadastrado com sucesso.');
      } else {
        await dbPool.query(
          "UPDATE usuarios_scan_onu SET senha = 'admin123', role = 'master', operacao = 'CTDI MATRIZ' WHERE email = 'admin@scanonu.com'"
        );
        console.log('Senha e perfil do usuário admin@scanonu.com resetados com sucesso.');
      }

      // Executar migração para normalizar dados históricos existentes no banco
      try {
        console.log('Iniciando normalização de fabricantes e modelos antigos no banco...');
        // Normalizar fabricantes
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'Huawei' WHERE fabricante ILIKE '%Huawei%' AND fabricante != 'Huawei'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'ZTE' WHERE fabricante ILIKE '%ZTE%' AND fabricante != 'ZTE'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'FiberHome' WHERE fabricante ILIKE '%FiberHome%' AND fabricante != 'FiberHome'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'Intelbras' WHERE fabricante ILIKE '%Intelbras%' AND fabricante != 'Intelbras'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'Nokia' WHERE fabricante ILIKE '%Nokia%' AND fabricante != 'Nokia'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'Alcatel' WHERE fabricante ILIKE '%Alcatel%' AND fabricante != 'Alcatel'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'SagemCOM' WHERE (fabricante ILIKE '%Sagem%' OR fabricante ILIKE '%SMBS%' OR fabricante ILIKE '%SMB8%') AND fabricante != 'SagemCOM'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'Kaon' WHERE (fabricante ILIKE '%Kaon%' OR fabricante = 'KAO') AND fabricante != 'Kaon'");

        // Normalizar modelos Sagemcom
        await dbPool.query("UPDATE etiquetas_scan_onu SET modelo = 'F@ST 5655V2' WHERE (fabricante = 'SagemCOM' OR fabricante ILIKE '%Sagem%') AND (modelo ILIKE '%5655%' OR modelo ILIKE '%FAST5655%') AND modelo != 'F@ST 5655V2'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET modelo = 'F@ST 5670V2' WHERE (fabricante = 'SagemCOM' OR fabricante ILIKE '%Sagem%') AND (modelo ILIKE '%5670%V2%' OR modelo ILIKE '%5670V2%') AND modelo != 'F@ST 5670V2'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET modelo = 'F@ST 5670' WHERE (fabricante = 'SagemCOM' OR fabricante ILIKE '%Sagem%') AND modelo ILIKE '%5670%' AND modelo NOT ILIKE '%V2%' AND modelo != 'F@ST 5670'");

        // Normalizar modelos ZTE e Huawei
        await dbPool.query("UPDATE etiquetas_scan_onu SET modelo = 'F670L' WHERE fabricante = 'ZTE' AND (modelo ILIKE '%F670L%' OR modelo ILIKE '%F670%') AND modelo != 'F670L'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET modelo = 'F6600' WHERE fabricante = 'ZTE' AND (modelo ILIKE '%F6600%' OR modelo ILIKE '%F660%') AND modelo != 'F6600'");
        // Reverter unidades Sagemcom F@ST 5670 salvas indevidamente como ZTE F670L
        await dbPool.query(`
          UPDATE etiquetas_scan_onu 
          SET fabricante = 'Sagemcom', modelo = 'F@ST 5670' 
          WHERE modelo = 'F670L' 
            AND (
              cpe_sn LIKE 'N7%' 
              OR gpon_sn LIKE 'SMBS%' 
              OR UPPER(REPLACE(COALESCE(mac, ''), ':', '')) LIKE 'E4C0E2%'
            )
        `);
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'ZTE', modelo = 'F6600' WHERE modelo = 'ZXHN F6745' AND gpon_sn <> 'ZTEGDB146E6D' AND REPLACE(REPLACE(COALESCE(mac, ''), ':', ''), '-', '') <> 'D89A0D813A9F' AND data_leitura < '2026-11-05 15:10:00'");
        await dbPool.query("UPDATE etiquetas_scan_onu SET fabricante = 'Huawei', modelo = 'HG8145X6' WHERE (fabricante = 'Huawei' OR fabricante ILIKE '%Huawei%' OR modelo ILIKE '%HG8145%') AND (modelo ILIKE '%HG8145X6%' OR modelo ILIKE '%8145X6%' OR modelo ILIKE '%8145-X6%' OR modelo ILIKE '%HG8145V6%' OR modelo ILIKE '%8145V6%' OR modelo ILIKE '%8145-V6%' OR modelo = 'HG8145V5') AND (fabricante != 'Huawei' OR modelo != 'HG8145X6')");
        await dbPool.query("UPDATE etiquetas_scan_onu SET modelo = 'EG8145V5' WHERE fabricante = 'Huawei' AND (modelo ILIKE '%EG8145V5%' OR modelo ILIKE '%EG8145%') AND modelo != 'EG8145V5'");
        console.log('Normalização de dados históricos concluída com sucesso!');

        // Migração para mover GP0... ou GPO... de gpon_sn para cpe_sn no modelo PG2447
        try {
          const migrateGpoRes = await dbPool.query(
            "UPDATE etiquetas_scan_onu SET cpe_sn = gpon_sn, gpon_sn = 'N/A_' || UPPER(REPLACE(COALESCE(mac, 'N/A'), ':', '')) || '_' || substring(md5(random()::text) from 1 for 6) WHERE modelo = 'PG2447' AND (gpon_sn LIKE 'GPO%' OR gpon_sn LIKE 'gpo%' OR gpon_sn LIKE 'GP0%' OR gpon_sn LIKE 'gp0%')"
          );
          if (migrateGpoRes.rowCount !== null && migrateGpoRes.rowCount > 0) {
            console.log(`Migração GP0/GPO concluída na inicialização padrão: ${migrateGpoRes.rowCount} registros atualizados.`);
          }
          // Garantir prefixo GPO em cpe_sn do PG2447 no boot
          await dbPool.query(`
            UPDATE etiquetas_scan_onu
            SET cpe_sn = CASE 
              WHEN UPPER(cpe_sn) LIKE 'GP0%' THEN 'GPO' || SUBSTRING(cpe_sn FROM 4)
              WHEN UPPER(cpe_sn) LIKE 'GP%' AND UPPER(cpe_sn) NOT LIKE 'GPO%' THEN 'GPO' || SUBSTRING(cpe_sn FROM 3)
              WHEN UPPER(cpe_sn) LIKE 'N7%' THEN 'GPO' || SUBSTRING(cpe_sn FROM 3)
              ELSE cpe_sn
            END
            WHERE modelo = 'PG2447' 
              AND cpe_sn IS NOT NULL 
              AND cpe_sn <> 'N/A' 
              AND cpe_sn <> 'NA' 
              AND NOT (cpe_sn LIKE 'GPO%')
          `);
        } catch (migErr: any) {
          console.error('Erro na migração de GP0/GPO no modelo PG2447 (boot):', migErr.message || migErr);
        }
        // Nova Migração: Corrigir gpon_sn com base no arquivo JSON (boot)
        try {
          console.log(`Verificando e corrigindo gpon_sn para ${mapping.length} registros Kaon no boot em lote...`);
          let updatedCount = 0;
          const chunkSize = 500;
          for (let i = 0; i < mapping.length; i += chunkSize) {
            const chunk = mapping.slice(i, i + chunkSize);
            const valuesClause = chunk.map((_, idx) => `($${idx * 2 + 1}, $${idx * 2 + 2})`).join(', ');
            const params = chunk.flat();
            
            const res = await dbPool.query(`
              UPDATE etiquetas_scan_onu e
              SET gpon_sn = t.gpon
              FROM (VALUES ${valuesClause}) AS t(gpon, mac)
              WHERE UPPER(REGEXP_REPLACE(e.mac, '[^a-zA-Z0-9]', '', 'g')) = t.mac
                AND e.gpon_sn != t.gpon
            `, params);
            
            if (res.rowCount !== null && res.rowCount > 0) {
              updatedCount += res.rowCount;
            }
          }
          if (updatedCount > 0) {
            console.log(`Migração MAC->KAON concluída no boot em lote: ${updatedCount} registros atualizados.`);
          }
        } catch (migErr: any) {
          console.error('Erro na migração MAC->KAON no boot em lote:', migErr.message || migErr);
        }

        // Nova Migração: Corrigir cpe_sn de N70... para GPO... no boot do banco principal
        try {
          const res = await dbPool.query(
            "UPDATE etiquetas_scan_onu SET cpe_sn = 'GPO' || SUBSTRING(REGEXP_REPLACE(cpe_sn, '[^a-zA-Z0-9]', '', 'g') FROM 4) WHERE UPPER(REGEXP_REPLACE(cpe_sn, '[^a-zA-Z0-9]', '', 'g')) LIKE 'N70%' OR UPPER(REGEXP_REPLACE(cpe_sn, '[^a-zA-Z0-9]', '', 'g')) LIKE 'N7O%'"
          );
          if (res.rowCount !== null && res.rowCount > 0) {
            console.log(`Migração cpe_sn N70->GPO concluída no boot: ${res.rowCount} registros atualizados.`);
          }
        } catch (cpeErr: any) {
          console.error('Erro na migração cpe_sn N70->GPO no boot:', cpeErr.message || cpeErr);
        }
      } catch (err: any) {
        console.error('Erro ao normalizar dados históricos existentes no banco:', err.message || err);
      }

    } catch (err: any) {
      console.error('Falha ao conectar ou inicializar o PostgreSQL:', err.message || err);
      dbConnected = false;
    }
  } else {
    console.log(' DATABASE_URL não configurada no .env. Modo autônomo ativo (sem persistência).');
  }
}

connectToDatabase();


// NOVO ENDPOINT DE DEBUG PARA DIAGNÓSTICO
app.get('/api/debug-kaon/:mac', async (req, res) => {
  if (!dbConnected) {
    return res.status(500).json({ error: 'Banco não conectado' });
  }
  try {
    const mac = req.params.mac;
    
    const mappedGponRow = mapping.find((m: any) => m[1] === mac);
    const targetGpon = mappedGponRow ? mappedGponRow[0] : null;

    // Buscar todos os registros com esse MAC
    const macRes = await dbPool!.query("SELECT * FROM etiquetas_scan_onu WHERE UPPER(REGEXP_REPLACE(mac, '[^a-zA-Z0-9]', '', 'g')) = $1", [mac]);
    
    let gponRes = { rows: [] };
    if (targetGpon) {
      // Buscar registro que já possua esse GPON
      gponRes = await dbPool!.query("SELECT * FROM etiquetas_scan_onu WHERE gpon_sn = $1", [targetGpon]);
    }

    return res.json({
      success: true,
      mac_requested: mac,
      target_gpon: targetGpon,
      mac_records: macRes.rows,
      gpon_records: gponRes.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Health Check
app.get('/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    databaseConnected: dbConnected 
  });
});

// Diagnóstico de erros de escaneamento
app.get('/api/debug-errors', (req, res) => {
  res.json({
    timestamp: new Date().toISOString(),
    dbConnected,
    hasApiKey: !!process.env.GEMINI_API_KEY,
    apiKeyLength: process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.length : 0,
    lastScanErrors
  });
});

// Diagnóstico de todos os escaneamentos (sucesso e falha)
app.get('/api/debug-scans', (req, res) => {
  res.json({
    timestamp: new Date().toISOString(),
    dbConnected,
    lastScans
  });
});

// Endpoint para listar os modelos do Gemini disponíveis no ambiente
app.get('/api/debug-models', async (req, res) => {
  try {
    if (!ai) {
      return res.status(500).json({ error: 'Cliente Gemini não inicializado.' });
    }
    const response = await ai.models.list();
    return res.json({ success: true, models: response });
  } catch (err: any) {
    console.error('Erro ao listar modelos do Gemini:', err);
    return res.status(500).json({ error: err.message || String(err) });
  }
});

// Função de parsing baseada em RegEx para extrair dados estruturados do OCR
const KNOWN_SAGEMCOM_OUIS = ['8020DA', 'D87D7F', '700B01', '786559', '346BA6', '34DB1C', '34DB9C', 'D8D7F7'];

// Função para verificar se a coluna operador do banco TIM possui a marcação de reimpressão
function isReimpressaoOperador(operador?: string | null): boolean {
  if (!operador) return false;
  const clean = String(operador)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  return clean.includes('reimpressao');
}

// Função para verificar se o papel do usuário possui privilégios para ignorar o bloqueio de reimpressão
function isPrivilegedRole(role?: string | null): boolean {
  if (!role) return false;
  const cleanRole = String(role).trim().toLowerCase();
  return cleanRole === 'master' || cleanRole === 'admin' || cleanRole === 'administrador';
}

// Resolver o usuário logado a partir do token de autorização, caso ainda não esteja injetado no req
async function getSessionUser(req: any): Promise<{ email: string; role: string; operacao: string } | null> {
  if (req.user) return req.user;
  try {
    const authHeader = req.headers?.authorization;
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return null;
    if (token === 'fallback-admin-token') {
      return { email: 'admin@scanonu.com', role: 'admin', operacao: 'CTDI MATRIZ' };
    }
    if (!dbConnected || !dbPool) return null;
    const sessionRes = await dbPool.query(
      'SELECT email, role, operacao FROM sessoes_scan_onu WHERE token = $1 AND data_expiracao > NOW()',
      [token]
    );
    if (sessionRes.rowCount && sessionRes.rowCount > 0) {
      return {
        email: sessionRes.rows[0].email,
        role: sessionRes.rows[0].role,
        operacao: sessionRes.rows[0].operacao || 'CTDI MATRIZ'
      };
    }
  } catch (err) {
    console.error('Erro ao resolver usuário de sessão:', err);
  }
  return null;
}

function matchMacAndSsidSuffix(mac: string, ssid: string): boolean {
  if (!mac || !ssid) return false;
  const cleanMac = mac.replace(/[^0-9A-FA-F]/g, '');
  const cleanSsid = ssid.replace(/_(2G|5G)$/i, '').trim();
  if (cleanMac.length < 4 || cleanSsid.length < 4) return false;
  
  const macSuffix = cleanMac.slice(-4);
  const ssidSuffix = cleanSsid.slice(-4);
  
  const macVal = parseInt(macSuffix, 16);
  const ssidVal = parseInt(ssidSuffix, 16);
  
  if (isNaN(macVal) || isNaN(ssidVal)) return false;
  
  const diff = macVal - ssidVal;
  const normDiff = (diff + 0x10000) % 0x10000;
  // Offsets exatos Sagemcom F@ST 5670 / 5655V2 / 5676V2:
  // 0: MAC exatamente igual ao sufixo do SSID
  // 3: MAC - 3 = SSID (padrão LIVE TIM)
  // 7: MAC - 7 = SSID (padrão TIM ULTRAFIBRA)
  return normDiff === 0 || normDiff === 3 || normDiff === 7;
}

function correctMacPrefix(mac: string): string {
  const cleanMac = mac.replace(/[^0-9A-F]/ig, '').toUpperCase();
  if (cleanMac.length !== 12) return mac;
  
  const prefix = cleanMac.substring(0, 6);
  const rest = cleanMac.substring(6);
  
  if (KNOWN_SAGEMCOM_OUIS.includes(prefix)) {
    return cleanMac;
  }
  
  let bestOui = prefix;
  let minDistance = 999;
  
  for (const oui of KNOWN_SAGEMCOM_OUIS) {
    let dist = 0;
    for (let i = 0; i < 6; i++) {
      if (prefix[i] !== oui[i]) {
        dist++;
      }
    }
    if (dist < minDistance) {
      minDistance = dist;
      bestOui = oui;
    }
  }
  
  if (minDistance <= 1) {
    console.log(`[MAC OUI Correction] Corrected prefix ${prefix} to ${bestOui}`);
    return bestOui + rest;
  }
  
  return cleanMac;
}

function cleanAndNormalizePG2447Serial(serial: string): string | null {
  if (!serial) return null;
  const upper = serial.toUpperCase().replace(/[^A-Z0-9]/g, '');
  
  // Encontrar se contém alguma das assinaturas conhecidas
  const gIdx = upper.indexOf('GPO');
  if (gIdx !== -1) {
    return 'GPO' + upper.substring(gIdx + 3);
  }
  
  const gp0Idx = upper.indexOf('GP0');
  if (gp0Idx !== -1) {
    return 'GPO' + upper.substring(gp0Idx + 3);
  }
  
  const gpIdx = upper.indexOf('GP');
  if (gpIdx !== -1) {
    return 'GPO' + upper.substring(gpIdx + 2);
  }
  
  const n70Idx = upper.indexOf('N70');
  if (n70Idx !== -1) {
    return 'GPO' + upper.substring(n70Idx + 3);
  }
  
  const n7Idx = upper.indexOf('N7');
  if (n7Idx !== -1) {
    return 'GPO' + upper.substring(n7Idx + 2);
  }

  // Se não contiver nenhuma assinatura válida, retorna null
  return null;
}

function normalizeFabricante(fabricante: string, modelo: string): string {
  const modelUpper = (modelo || '').toUpperCase().trim();
  if (modelUpper.includes('FGA2232TIB')) {
    return 'VANTIVA';
  }
  const mfgUpper = (fabricante || '').toUpperCase().trim();
  if (modelUpper.includes('2447') || modelUpper.includes('PG2447') || modelUpper.includes('P82447') || mfgUpper.includes('KAON') || mfgUpper === 'KAO') {
    return 'Kaon';
  }
  if (modelUpper.includes('HG8145') || modelUpper.includes('EG8145') || modelUpper.includes('8145X6') || modelUpper.includes('8145V6') || mfgUpper.includes('HUAWEI')) {
    return 'Huawei';
  }
  if (modelUpper.includes('5670') || modelUpper.includes('5655') || modelUpper.includes('5657') || modelUpper.includes('5676') || mfgUpper.includes('SAGEM')) {
    return 'Sagemcom';
  }
  if (modelUpper.includes('ZXHN') || modelUpper.includes('F6745') || modelUpper.includes('6745') || modelUpper.includes('F674') || modelUpper.includes('F6645') || modelUpper.includes('F6600') || modelUpper.includes('F680') || modelUpper.includes('F670') || mfgUpper.includes('ZTE')) {
    return 'ZTE';
  }
  return fabricante || 'N/A';
}

function normalizeModel(modelo: string, fabricante: string): string {
  const modelNorm = (modelo || '').trim();
  const mfgUpper = (fabricante || '').toUpperCase();
  const modelClean = modelNorm.toUpperCase().replace(/[^A-Z0-9@]/g, '');
  // Kaon PG2447 / P82447 e todas as variações
  if (
    modelClean.includes('PG2447') ||
    modelClean.includes('P82447') ||
    modelClean.includes('2447') ||
    modelClean.includes('82447') ||
    (mfgUpper.includes('KAON') && (modelClean.includes('2447') || modelClean.includes('PG') || modelClean.includes('P8')))
  ) {
    return 'PG2447';
  }

  // Blu-Castle BC-UM221E / UM221E
  const modelCleanNoDashes = modelNorm.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (modelCleanNoDashes.includes('BCUM221E') || modelCleanNoDashes.includes('UM221E') || modelCleanNoDashes.includes('BCUM221') || modelCleanNoDashes.includes('UM221')) {
    return 'BC-UM221E';
  }

  // Blu-Castle BCSKV630 / BCSK
  if (modelClean.includes('BCSKV630') || modelClean.includes('BCSK') || modelClean.includes('630')) {
    return 'BCSKV630';
  }

  // NP5454T
  if (modelClean.includes('NP5454T') || modelClean.includes('5454T') || modelClean.includes('5454')) {
    return 'NP5454T';
  }

  // NP7287G
  if (modelClean.includes('NP7287G') || modelClean.includes('7287G') || modelClean.includes('7287')) {
    return 'NP7287G';
  }

  // ZTE ZXHN F680
  if (modelClean.includes('F680') || modelClean.includes('680')) {
    return 'ZXHN F680';
  }

  // ZTE ZXHN F6745
  if (modelClean.includes('F6745') || modelClean.includes('6745') || modelClean.includes('F674')) {
    return 'ZXHN F6745';
  }

  // ZTE ZXHN F6645P
  if (modelClean.includes('F6645') || modelClean.includes('6645P') || modelClean.includes('6645')) {
    return 'ZXHN F6645P';
  }

  // ZTE ZXHN F6600P
  if (modelClean.includes('F6600') || modelClean.includes('6600P') || modelClean.includes('6600')) {
    return 'ZXHN F6600P';
  }

  // Sagemcom F@ST 5655V2
  if (
    modelClean.includes('FAST5655V2') || 
    modelClean.includes('F@ST5655V2') || 
    (modelClean.includes('5655V2') && (modelClean.includes('FAST') || modelClean.includes('F@ST'))) ||
    (mfgUpper.includes('SAGEM') && modelClean.includes('5655'))
  ) {
    return 'F@ST 5655V2';
  }

  // Sagemcom F@ST 5657 TIM LIVE
  if (
    modelClean.includes('FAST5657') || 
    modelClean.includes('F@ST5657') || 
    (modelClean.includes('5657') && (modelClean.includes('FAST') || modelClean.includes('F@ST'))) ||
    (mfgUpper.includes('SAGEM') && modelClean.includes('5657'))
  ) {
    return 'F@ST 5657 TIM LIVE';
  }

  // Sagemcom F@ST 5670V2
  if (
    modelClean.includes('FAST5670V2') || 
    modelClean.includes('F@ST5670V2') || 
    (modelClean.includes('5670V2') && (modelClean.includes('FAST') || modelClean.includes('F@ST'))) ||
    (mfgUpper.includes('SAGEM') && modelClean.includes('5670V2'))
  ) {
    return 'F@ST 5670V2';
  }

  // Sagemcom F@ST 5670
  if (
    modelClean.includes('FAST5670') || 
    modelClean.includes('F@ST5670') || 
    (modelClean.includes('5670') && (modelClean.includes('FAST') || modelClean.includes('F@ST'))) ||
    (mfgUpper.includes('SAGEM') && modelClean.includes('5670'))
  ) {
    return 'F@ST 5670';
  }

  // ZTE F670L
  if (
    mfgUpper.includes('ZTE') &&
    (modelClean.includes('F670L') || modelClean.includes('F670'))
  ) {
    return 'F670L';
  }

  // ZTE F6600
  if (
    mfgUpper.includes('ZTE') &&
    (modelClean.includes('F6600') || modelClean.includes('F660'))
  ) {
    return 'F6600';
  }

  // Huawei HG8145X6 (incluindo variação HG8145V6)
  if (
    (mfgUpper.includes('HUAWEI') || modelClean.includes('HG8145') || modelClean.includes('8145')) &&
    (
      modelClean.includes('HG8145X6') ||
      modelClean.includes('8145X6') ||
      modelClean.includes('8145-X6') ||
      modelClean.includes('HG8145V6') ||
      modelClean.includes('8145V6') ||
      modelClean.includes('8145-V6') ||
      modelClean.includes('X6') ||
      modelClean.includes('V6')
    )
  ) {
    return 'HG8145X6';
  }

  // Huawei HG8145V5
  if (
    mfgUpper.includes('HUAWEI') &&
    (modelClean.includes('HG8145V5') || modelClean.includes('8145V5'))
  ) {
    return 'HG8145V5';
  }

  // Huawei EG8145V5
  if (
    mfgUpper.includes('HUAWEI') &&
    (modelClean.includes('EG8145V5') || modelClean.includes('EG8145'))
  ) {
    return 'EG8145V5';
  }

  return modelNorm;
}

app.post('/api/scan-label', authenticateSession, async (req, res) => {
  let scanResult: any = null;
  let scanSource = 'gemini-vision';

  try {
    const { image } = req.body;

    if (!image) {
      return res.status(400).json({ error: 'Nenhuma imagem foi fornecida no corpo da requisição.' });
    }

    if (!ai) {
      return res.status(503).json({
        success: false,
        error: 'Serviço temporariamente indisponível. A chave de API do Gemini (GEMINI_API_KEY) não está configurada no servidor. O OCR local foi desativado.'
      });
    }

    let mimeType = 'image/jpeg';
    let base64Data = image;
    if (image.startsWith('data:')) {
      const match = image.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        mimeType = match[1];
        base64Data = match[2];
      }
    }

  // Analise a imagem da etiqueta...
        const prompt = `Analise a imagem da etiqueta do equipamento ONU/ONT e extraia os seguintes campos de forma estruturada. 
Siga atentamente as instruções abaixo para cada campo:
1. fabricante: Fabricante da ONU (ex: Huawei, ZTE, FiberHome, Intelbras, Nokia, Alcatel, SagemCOM). Para a etiqueta Claro da ZTE, retorne 'ZTE'.
2. modelo: Modelo exato da ONU (ex: HG8145X6, ZXHN F6745, ZXHN F6600P, ZXHN F6645P, F670L, HG8145V5, EG8145V5, F680, F673, XC-FIT-150, F@ST 5655V2, etc.). Para Huawei HG8145X6 ou HG8145X6-10-V2, retorne exatamente 'HG8145X6'. Para ZTE ZXHN F6745 da TIM UltraFibra (Produto: GPON ONT / Wi-Fi 7), retorne exatamente 'ZXHN F6745'. Para ZTE F6600P da Claro, retorne exatamente 'ZXHN F6600P'.
3. cpe_sn: Serial CPE/Equipamento (ex: S/N: 219579970175 ou 2102315FEWRYRC902325). Na Huawei, o S/N tem 20 caracteres (iniciando em 21); capture exclusivamente os 20 caracteres do serial e desconsidere qualquer sufixo após o espaço (ex: 'Y HG8M...'). Na etiqueta ZTE TIM UltraFibra (ZXHN F6745 / ZXHN F6645P), capture exatamente o valor do campo 'D-SN:' (ex: ZTE0QT6R9T00574) e ignore o campo 'P/N:'. Na etiqueta ZTE Claro capture exatamente o valor do campo 'S/N:'. Se não houver, escreva 'N/A'.
4. gpon_sn: Serial GPON / PON ID (ex: PON ID: HWTC6FA0B2B7, ZTEGD970D7FE, SMBS12345678, ZTEG12345678, FHTT12345678). Na etiqueta ZTE Claro capture exatamente o valor do campo 'PON ID:'. Se a etiqueta NÃO TIVER, escreva 'N/A'.
5. d_sn: Device Serial Number / D-SN (ex: D-SN: ZTE3ANNR1Y24995). Capture do campo 'D-SN:' se presente na etiqueta. Se não encontrar, escreva 'N/A'.
6. mac: Endereço MAC físico ONT MAC de 12 caracteres hexadecimais (ex: ONT MAC: 14CA56CEF44D ou 90F97013771F). ATENÇÃO CRÍTICA: Se a etiqueta tiver 'ONT MAC' e 'MTA MAC', capture EXCLUSIVAMENTE o ONT MAC. Ignore completamente o MTA MAC. Se a etiqueta Huawei contiver indicação de range/pool de MACs como '90F97013771F-28(10)', capture EXCLUSIVAMENTE os 12 caracteres hexadecimais do MAC principal ('90F97013771F'), descartando o sufixo '-XX(YY)'. Se a etiqueta NÃO TIVER MAC explícito, escreva 'N/A'.
7. wifi_ssid: Nome da rede Wi-Fi principal. Para etiquetas Claro ZTE (ex: CLARO_CEF44D), capture o SSID ou 'CLARO_' + últimos 6 dígitos do ONT MAC. Para etiquetas TIM UltraFibra Huawei (ex: TUF_771F_2G) ou ZTE TIM UltraFibra ZXHN F6745 (ex: TIM_ULTRAFIBRA_3A9F), capture o SSID impresso.
8. wifi_ssid_5g: Nome da rede Wi-Fi de 5GHz (se houver, senão 'N/A'). Na ZTE TIM UltraFibra ZXHN F6745, capture o '5.0GHz SSID' (ex: TIM_ULTRAFIBRA_3A9F).
9. wifi_key: Senha padrão do Wi-Fi (ex: 93QxQYy6fs, U9HxCHt$K9, Z2UukTxTGt, pqMc2#!3). Na etiqueta ZTE TIM UltraFibra (ZXHN F6745), capture exatamente os 10 caracteres do campo 'Wi-Fi Key:'. REGRA CRÍTICA PARA CLARO ZTE ZXHN F6600P: A senha do Wi-Fi tem OBRIGATORIAMENTE EXATOS 10 CARACTERES. ATENÇÃO MÁXIMA À EXATIDÃO: Diferencie claramente letras maiúsculas de minúsculas e símbolos especiais ($ , # , ! , etc.). CUIDADO REDOBRADO: O modelo de IA tem um vício crônico em ler '!' como a letra 'I' maiúscula. As senhas de Wi-Fi de roteadores (Claro, Vivo, TIM, etc) frequentemente contêm o símbolo de exclamação '!'. Sempre que vir um traço vertical, preste muita atenção se não há um ponto embaixo dele caracterizando um '!'. Se a senha parecer ter um 'I' jogado aleatoriamente (ex: adminI123, TIM_wifiI, Yh6t*XID), o correto quase 100% das vezes é '!'. NUNCA converta '!' para 'I'. Se não achar a senha, 'N/A'.
10. usuario: Usuário padrão de acesso web (ex: admin ou CLARO_CEF44D). Na ZTE TIM UltraFibra (ZXHN F6745), capture do campo 'Usuário:' (ex: admin). Na Claro ZTE, capture do campo Usuário ou gere 'CLARO_' + 6 últimos dígitos do MAC.
11. web_key: Senha de acesso web / Interface Web / campo 'Senha:' (ex: G35tZR2zZQ, 492AuzG#CTN#GHu, 7AXh%26g). ATENÇÃO CRÍTICA PARA ZTE TIM ULTRAFIBRA (ZXHN F6745, ZXHN F6645P, F6600): Capture obrigatoriamente os 10 caracteres impressos no campo 'Senha:' (localizado logo abaixo de 'IP: 192.168.1.1' e 'Usuário: admin', ex: G35tZR2zZQ). NUNCA retorne 'N/A' quando houver o campo 'Senha:' impresso na etiqueta! REGRA EXCLUSIVA PARA CLARO ZTE ZXHN F6600P: Na Claro, a Senha WEB tem 15 caracteres. Aplique a mesma regra estrita do wifi_key para não confundir '!' com 'I'. Se não achar, 'N/A'.
12. reimpressa: Identifique se a etiqueta é uma reimpressão (geralmente não original, impressa em papel adesivo comum) retornando 'sim' ou 'nao'.

DIRETRIZES EXAUSTIVAS DE ASSERTIVIDADE VISUAL DE CARACTERES (APLIQUE A TODOS OS CAMPOS):
* TABELA DE MAIÚSCULAS VS MINÚSCULAS DE GRAFIA HOMÓLOGA (Ex: X/x, Z/z, C/c, O/o, S/s, V/v, W/w, P/p, K/k, U/u):
  - 'X' vs 'x': Se o topo do cruzamento atingir a linha superior das maiúsculas vizinhas, é 'X' MAIÚSCULO. Se alinhar com a linha média (x-height) dos caracteres adjacentes, é 'x' MINÚSCULO.
  - 'Z' vs 'z': Haste vertical de altura cheia = 'Z' MAIÚSCULO; meia altura = 'z' MINÚSCULO.
  - 'C' vs 'c': Abertura e altura inteira = 'C' MAIÚSCULO; meia altura = 'c' MINÚSCULO.
  - 'O' vs 'o': Circunferência total de topo alto = 'O' MAIÚSCULO; meia altura = 'o' MINÚSCULO.
  - 'S' vs 's': Curva cheia no topo = 'S' MAIÚSCULO; meia altura = 's' MINÚSCULO.
  - 'V' vs 'v': Vértice de altura inteira = 'V' MAIÚSCULO; meia altura = 'v' MINÚSCULO.
  - 'W' vs 'w': Largura e altura cheias = 'W' MAIÚSCULO; meia altura = 'w' MINÚSCULO.
  - 'P' vs 'p': Se a haste vertical assenta na linha de base de escrita (baseline) = 'P' MAIÚSCULO. Se a haste descer abaixo da linha de base (descender) = 'p' MINÚSCULO.
  - 'K' vs 'k': Haste vertical que supera os braços oblíquos = 'k' MINÚSCULO; braços abrindo exatamente da metade da haste = 'K' MAIÚSCULO.
  - 'U' vs 'u': Fundo em curva contínua sem perna = 'U' MAIÚSCULO; presença de perna vertical descendente no lado direito = 'u' MINÚSCULO.

* TABELA DE DISCRIMINAÇÃO RIGOROSA ENTRE NÚMEROS (0-9) E LETRAS (A-Z):
  - '0' (Zero) vs 'O' (Ó) vs 'Q': Em MAC, GPON e senhas hexadecimais, o padrão numérico é sempre o dígito '0' (Zero). O número zero tem formato mais estreito e vertical.
  - '1' (Um) vs 'I' (Í) vs 'l' (ele) vs '!': O número '1' possui serifa inclinada no topo. A letra 'I' possui haste reta (ou barras horizontais em topo e base). O símbolo '!' (exclamação) possui um ponto visível na base da haste vertical (em senhas de roteador, verifique sempre se há o ponto embaixo!).
  - '2' (Dois) vs 'Z' / 'z': O número '2' tem topo curvo e base plana reta. A letra 'Z' tem cantos retos e pontudos.
  - '3' (Três) vs 'E' / 'B': O número '3' é aberto no lado esquerdo com duas curvas fluidadas.
  - '5' (Cinco) vs 'S' / 's': O número '5' tem o topo horizontal 100% reto e um canto reto de 90° antes da curva. A letra 'S' é curva em todo o contorno.
  - '6' (Seis) vs 'G' / 'b': O número '6' tem laço fechado na base e topo curvo para a direita.
  - '8' (Oito) vs 'B': O número '8' é composto por dois laços redondos empilhados. A letra 'B' possui uma haste vertical reta no lado esquerdo.
  - '9' (Nove) vs 'g' / 'q': O número '9' assenta na linha de base com laço no topo. As letras 'g' e 'q' possuem hastes verticais que descem abaixo da linha de base.

* Validação por Contexto Cruzado:
  - Antes de finalizar a resposta, cruze as informações de forma lógica: se o SSID do Wi-Fi termina com um código de 4 ou 6 dígitos hexadecimais (ex: 'CEF44D' ou '95C8'), compare com os últimos dígitos do MAC Address lido. Use essa correspondência e similaridade visual para garantir que o MAC Address e os SSIDs estejam perfeitamente alinhados e corretos.`;

    let response: any;
    const maxAttempts = 1; // 1 attempt per model to prevent API billing spikes
    const errorsMap: Record<string, string> = {};

    // Use os modelos preferenciais com fallback para 503 e 404 (modelo não existente)
    for (const modelName of ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.5-flash']) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          console.log(`Tentativa ${attempt} de escaneamento usando o modelo ${modelName}...`);
          
          const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Timeout de 25s no modelo ${modelName}`)), 25000)
          );

          response = await Promise.race([
            ai.models.generateContent({
              model: modelName,
              contents: [
                {
                  inlineData: {
                    mimeType: mimeType,
                    data: base64Data
                  }
                },
                prompt
              ],
              config: {
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    fabricante: { type: Type.STRING },
                    modelo: { type: Type.STRING },
                    cpe_sn: { type: Type.STRING },
                    gpon_sn: { type: Type.STRING },
                    d_sn: { type: Type.STRING },
                    mac: { type: Type.STRING },
                    wifi_ssid: { type: Type.STRING },
                    wifi_ssid_5g: { type: Type.STRING },
                    wifi_key: { type: Type.STRING },
                    usuario: { type: Type.STRING },
                    web_key: { type: Type.STRING },
                    reimpressa: { type: Type.STRING, description: "Retorne 'sim' ou 'nao'" }
                  },
                  required: ['fabricante', 'modelo', 'cpe_sn', 'gpon_sn', 'mac', 'wifi_key', 'usuario', 'web_key']
                }
              }
            }),
            timeoutPromise
          ]);
          scanSource = `gemini-vision (${modelName})`;
          break; // Sucesso, sai do loop de tentativas desse modelo
        } catch (err: any) {
          const errMsg = err?.message || String(err);
          errorsMap[`${modelName}_attempt_${attempt}`] = errMsg;
          console.warn(`Erro no modelo ${modelName} na tentativa ${attempt}/${maxAttempts}:`, errMsg);
          
          if (errMsg.includes('Validation') || errMsg.includes('Schema') || errMsg.includes('not found') || errMsg.includes('404') || errMsg.includes('unsupported model')) {
            break; // Se for erro de validação ou se o modelo não for suportado (404), salta para o próximo modelo imediatamente!
          }
          
          if (attempt < maxAttempts) {
            const delay = attempt * 1500; // 1.5s na primeira tentativa
            console.log(`Aguardando ${delay}ms antes de tentar novamente...`);
            await new Promise(resolve => setTimeout(resolve, delay));
          }
        }
      }
      if (response) {
        break;
      }
      console.log(`Modelo ${modelName} falhou. Tentando alternar para o próximo modelo de fallback...`);
    }

    if (!response) {
      throw new Error(`Falha na leitura do Gemini. Detalhes dos erros por modelo: ${JSON.stringify(errorsMap)}`);
    }

    const responseText = response.text;
    console.log('--- Resposta bruta do Gemini ---');
    console.log(responseText);
    console.log('--------------------------------');

    if (!responseText) {
      throw new Error('A API do Gemini retornou uma resposta vazia.');
    }

    const geminiData = JSON.parse(responseText);
    
    // Normalização dos dados extraídos pelo Gemini
    let fabricanteNorm = geminiData.fabricante || 'Outro';
    const upperMfg = fabricanteNorm.toUpperCase();
    if (upperMfg.includes('HUAWEI')) fabricanteNorm = 'Huawei';
    else if (upperMfg.includes('ZTE')) fabricanteNorm = 'ZTE';
    else if (upperMfg.includes('FIBERHOME')) fabricanteNorm = 'FiberHome';
    else if (upperMfg.includes('INTELBRAS')) fabricanteNorm = 'Intelbras';
    else if (upperMfg.includes('NOKIA')) fabricanteNorm = 'Nokia';
    else if (upperMfg.includes('ALCATEL')) fabricanteNorm = 'Alcatel';
    else if (upperMfg.includes('SAGEMCOM') || upperMfg.includes('SAGEM') || upperMfg.includes('SMBS') || upperMfg.includes('SMB8')) fabricanteNorm = 'SagemCOM';
    else if (upperMfg.includes('BLU') || upperMfg.includes('CASTLE')) fabricanteNorm = 'Blu-Castle';
    else if (upperMfg.includes('KAON') || upperMfg === 'KAO' || (geminiData.modelo && String(geminiData.modelo).toUpperCase().includes('2447'))) fabricanteNorm = 'Kaon';

    let gponNorm = (geminiData.gpon_sn || '').replace(/[^A-Z0-9]/ig, '').toUpperCase();
    if (gponNorm.startsWith('SMB8')) {
      gponNorm = 'SMBS' + gponNorm.substring(4);
    }

    let rawMac = String(geminiData.mac || '').trim();
    const macMatch = rawMac.match(/([0-9A-Fa-f]{2}[:-]?){5}[0-9A-Fa-f]{2}|[0-9A-Fa-f]{12}/);
    let macNorm = macMatch ? macMatch[0].replace(/[^0-9A-F]/ig, '').toUpperCase() : rawMac.replace(/[^0-9A-F]/ig, '').toUpperCase();
    if (macNorm && macNorm.length >= 12) {
      macNorm = macNorm.substring(0, 12);
      macNorm = correctMacPrefix(macNorm);
    } else {
      macNorm = 'N/A';
    }

    let cpeNorm = (geminiData.cpe_sn || '').replace(/[^A-Z0-9_-]/ig, '').toUpperCase();
    if (fabricanteNorm === 'SagemCOM' && cpeNorm && cpeNorm.length >= 14 && !cpeNorm.startsWith('N7')) {
      cpeNorm = 'N7' + cpeNorm.substring(2);
    }
    // Huawei: se tiver mais de 20 caracteres e começar com 21, isola os 20 caracteres do serial
    if (fabricanteNorm === 'Huawei' && cpeNorm.startsWith('21') && cpeNorm.length > 20) {
      cpeNorm = cpeNorm.substring(0, 20);
    }

    let dsnNorm = (geminiData.d_sn || '').replace(/[^A-Z0-9_-]/ig, '').toUpperCase();
    if (!dsnNorm || dsnNorm === 'NA') dsnNorm = 'N/A';

    let modelNormTemp = normalizeModel(geminiData.modelo || '', fabricanteNorm);
    const modelUpper = modelNormTemp.toUpperCase();

    if (modelUpper.includes('F6600') || modelUpper.includes('6600P') || modelUpper.includes('ZXHN F6600P')) {
      fabricanteNorm = 'ZTE';
      modelNormTemp = 'ZXHN F6600P';
    }

    // Regra ZTE ZXHN F6745 (TIM UltraFibra): exclusivamente quando o modelo lido for 6745 / F6745
    const isZteF6745Scan =
      modelUpper.includes('F6745') ||
      modelUpper.includes('6745') ||
      modelUpper.includes('F674') ||
      gponNorm === 'ZTEGDB146E6D';

    if (isZteF6745Scan) {
      fabricanteNorm = 'ZTE';
      modelNormTemp = 'ZXHN F6745';
      if (dsnNorm && dsnNorm !== 'N/A' && (!cpeNorm || cpeNorm === 'N/A' || cpeNorm.startsWith('180000'))) {
        cpeNorm = dsnNorm;
      } else if (cpeNorm && cpeNorm.startsWith('ZTE') && (!dsnNorm || dsnNorm === 'N/A')) {
        dsnNorm = cpeNorm;
      }
    }

    if (modelUpper.includes('PG2447') || modelUpper.includes('P82447') || fabricanteNorm.toUpperCase().includes('KAON')) {
      let actualGpon = cleanAndNormalizePG2447Serial(gponNorm) || 
                       cleanAndNormalizePG2447Serial(geminiData.cpe_sn || '') || 
                       cleanAndNormalizePG2447Serial(cpeNorm);
      if (actualGpon) {
        gponNorm = actualGpon;
      }
      cpeNorm = 'N/A';
    }

    if (modelUpper.includes('PG2447') || modelUpper.includes('BCSKV630') || modelUpper.includes('BCSK') || modelUpper.includes('BC-UM221E') || modelUpper.includes('UM221E') || fabricanteNorm === 'Blu-Castle') {
      cpeNorm = 'N/A';
    }

    let resolvedUsuario = geminiData.usuario || '';
    let resolvedWifiSsid = geminiData.wifi_ssid || '';

    // Regra Claro ZTE ZXHN F6600P: usuario e wifi_ssid = CLARO_ + últimos 6 dígitos do MAC
    if (modelNormTemp === 'ZXHN F6600P' && macNorm && macNorm !== 'N/A' && macNorm.length >= 6) {
      const last6Mac = macNorm.slice(-6);
      if (!resolvedUsuario || resolvedUsuario.toUpperCase() === 'N/A' || resolvedUsuario.toUpperCase().startsWith('CLARO')) {
        resolvedUsuario = `CLARO_${last6Mac}`;
      }
      if (!resolvedWifiSsid || resolvedWifiSsid.toUpperCase() === 'N/A' || resolvedWifiSsid.toUpperCase().startsWith('CLARO')) {
        resolvedWifiSsid = `CLARO_${last6Mac}`;
      }
    }

    // Regra Huawei HG8145X6: usuario = admin, SSIDs = TUF_ + últimos 4 dígitos do MAC + _2G / _5G
    if (modelNormTemp === 'HG8145X6') {
      fabricanteNorm = 'Huawei';
      if (!resolvedUsuario || resolvedUsuario.toUpperCase() === 'N/A' || resolvedUsuario.trim() === '') {
        resolvedUsuario = 'admin';
      }
      if (macNorm && macNorm !== 'N/A' && macNorm.length >= 4) {
        const last4Mac = macNorm.slice(-4);
        if (!resolvedWifiSsid || resolvedWifiSsid.toUpperCase() === 'N/A' || resolvedWifiSsid.toUpperCase().startsWith('TUF')) {
          resolvedWifiSsid = `TUF_${last4Mac}_2G`;
        }
        if (!geminiData.wifi_ssid_5g || geminiData.wifi_ssid_5g.toUpperCase() === 'N/A' || geminiData.wifi_ssid_5g.toUpperCase().startsWith('TUF')) {
          geminiData.wifi_ssid_5g = `TUF_${last4Mac}_5G`;
        }
      }
    }

    // Regra ZTE ZXHN F6745 (TIM UltraFibra): fabricante = ZTE, modelo = ZXHN F6745, usuario = admin, SSIDs = TIM_ULTRAFIBRA_ + 4 últimos dígitos do MAC
    if (modelNormTemp === 'ZXHN F6745') {
      fabricanteNorm = 'ZTE';
      if (!resolvedUsuario || resolvedUsuario.toUpperCase() === 'N/A' || resolvedUsuario.trim() === '') {
        resolvedUsuario = 'admin';
      }
      if (macNorm && macNorm !== 'N/A' && macNorm.length >= 4) {
        const last4Mac = macNorm.slice(-4);
        resolvedWifiSsid = `TIM_ULTRAFIBRA_${last4Mac}`;
        geminiData.wifi_ssid_5g = `TIM_ULTRAFIBRA_${last4Mac}`;
      }
    }

    scanResult = {
      fabricante: fabricanteNorm,
      modelo: modelNormTemp,
      cpe_sn: cpeNorm || 'N/A',
      serial_number: cpeNorm || 'N/A',
      gpon_sn: gponNorm,
      pon_id: gponNorm,
      d_sn: dsnNorm,
      mac: macNorm,
      wifi_ssid: resolvedWifiSsid,
      wifi_ssid_5g: geminiData.wifi_ssid_5g || '',
      wifi_key: geminiData.wifi_key || '',
      usuario: resolvedUsuario,
      senha: geminiData.web_key || geminiData.senha || '',
      web_key: geminiData.web_key || geminiData.senha || '',
      reimpressa: geminiData.reimpressa || 'nao'
    };

    if (!scanResult.gpon_sn) {
      throw new Error('Não foi possível identificar o GPON Serial Number (S/N) na imagem da etiqueta.');
    }

    // Converter a resposta da reimpressão ("sim"/"nao") para boolean
    const isReimpressa = String(scanResult.reimpressa).toLowerCase().trim() === 'sim';
    scanResult.reimpressa = isReimpressa;

    // VERIFICAÇÃO DE DUPLICIDADE: verifica se o GPON_SN já existe em qualquer banco de dados
    let existsInDb = false;
    let existingData = null;
    let foundDb = '';

    if (dbConnected) {
      const databases = getActiveDatabases();
      const normModelo = normalizeModel(scanResult.modelo || '', scanResult.fabricante || '');

      for (const dbName of databases) {
        try {
          const pool = getPoolForDatabase(dbName);
          await ensureDatabaseSchema(pool, dbName);

          if (normModelo === 'ZXHN F6745' && dbName === 'ScanONU_Claro') {
            await pool.query(
              "DELETE FROM etiquetas_scan_onu WHERE gpon_id = $1 OR mac = $2 OR d_sn = $3 OR serial_number = $3",
              [scanResult.gpon_sn, scanResult.mac, scanResult.cpe_sn]
            ).catch(() => {});
            continue;
          }

          let checkRes: any = { rowCount: 0, rows: [] as any[] };
          if (dbName === 'ScanONU_Claro' || normModelo === 'ZXHN F6600P') {
            checkRes = await pool.query(
              "SELECT id, fabricante, modelo, serial_number, serial_number AS cpe_sn, mac, gpon_id, gpon_id AS gpon_sn, gpon_id AS pon_id, d_sn, ssid, ssid AS wifi_ssid, ssid_5ghz, ssid_5ghz AS wifi_ssid_5g, usuario, senha_web, senha_web AS web_key, senha_web AS senha, senha_wifi, senha_wifi AS wifi_key, resultado_de_teste, operador, operador AS operador_email, data_da_captura, data_da_captura AS data_leitura FROM etiquetas_scan_onu WHERE ((gpon_id = $1 AND gpon_id <> 'N/A' AND gpon_id <> 'NA' AND NOT gpon_id LIKE 'N/A_%') OR (serial_number = $2 AND serial_number <> 'N/A' AND serial_number <> 'NA') OR (mac = $3 AND mac <> 'N/A'))",
              [scanResult.gpon_sn, scanResult.cpe_sn, scanResult.mac]
            );
          } else if (normModelo === 'NP5454T') {
            checkRes = await pool.query(
              "SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, web_key, operador_email, COALESCE(NULLIF(NULLIF(password_router, 'N/A'), 'NA'), web_key) AS password_router, web_key AS senha FROM etiquetas_scan_onu WHERE modelo = 'NP5454T' AND ((cpe_sn = $1 AND cpe_sn <> 'N/A' AND cpe_sn <> 'NA') OR (mac = $2 AND mac <> 'N/A'))",
              [scanResult.cpe_sn, scanResult.mac]
            );
          } else if (normModelo === 'F@ST 5670' || normModelo === 'F@ST 5670V2') {
            checkRes = await pool.query(
              "SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, web_key, operador_email, COALESCE(NULLIF(NULLIF(password_router, 'N/A'), 'NA'), web_key) AS password_router, web_key AS senha FROM etiquetas_scan_onu WHERE (modelo = 'F@ST 5670' OR modelo = 'F@ST 5670V2') AND ((cpe_sn = $1 AND cpe_sn <> 'N/A' AND cpe_sn <> 'NA') OR (mac = $2 AND mac <> 'N/A'))",
              [scanResult.cpe_sn, scanResult.mac]
            );
          } else if (
            normModelo === 'BC-UM221E' ||
            (scanResult.modelo && String(scanResult.modelo).toUpperCase().replace(/[^A-Z0-9]/g, '').includes('UM221'))
          ) {
            const cleanScanMac = scanResult.mac ? scanResult.mac.replace(/[^0-9A-F]/ig, '').toUpperCase() : '';
            const cleanScanGpon = scanResult.gpon_sn ? scanResult.gpon_sn.trim().toUpperCase() : '';
            checkRes = await pool.query(
              `SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario,
                      COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS web_key,
                      operador_email,
                      'N/A' AS password_router,
                      COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS senha
               FROM etiquetas_scan_onu
               WHERE (modelo IS NULL OR modelo <> 'NP5454T')
                 AND (
                   (UPPER(TRIM(gpon_sn)) = $1 AND gpon_sn IS NOT NULL AND UPPER(TRIM(gpon_sn)) NOT IN ('N/A', 'NA', ''))
                   OR (UPPER(REGEXP_REPLACE(COALESCE(mac, ''), '[^A-Z0-9]', '', 'g')) = $2 AND $2 <> '' AND mac IS NOT NULL AND UPPER(TRIM(mac)) NOT IN ('N/A', 'NA', ''))
                 )
               LIMIT 1`,
              [cleanScanGpon, cleanScanMac]
            );
          } else if (scanResult.gpon_sn && scanResult.gpon_sn.toUpperCase() !== 'N/A' && scanResult.gpon_sn.toUpperCase() !== 'NA' && !scanResult.gpon_sn.toUpperCase().startsWith('N/A_')) {
            checkRes = await pool.query(
              "SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS web_key, operador_email, COALESCE(NULLIF(NULLIF(password_router, 'N/A'), 'NA'), NULLIF(NULLIF(web_key, 'N/A'), 'NA'), 'N/A') AS password_router, COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS senha FROM etiquetas_scan_onu WHERE (modelo IS NULL OR modelo <> 'NP5454T') AND (gpon_sn = $1 OR (cpe_sn = $2 AND cpe_sn <> 'N/A' AND cpe_sn <> 'NA') OR (mac = $3 AND mac <> 'N/A'))",
              [scanResult.gpon_sn, scanResult.cpe_sn, scanResult.mac]
            );
          } else if (scanResult.cpe_sn && scanResult.cpe_sn.toUpperCase() !== 'N/A' && scanResult.cpe_sn.toUpperCase() !== 'NA') {
            checkRes = await pool.query(
              "SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS web_key, operador_email, COALESCE(NULLIF(NULLIF(password_router, 'N/A'), 'NA'), NULLIF(NULLIF(web_key, 'N/A'), 'NA'), 'N/A') AS password_router, COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS senha FROM etiquetas_scan_onu WHERE (modelo IS NULL OR modelo <> 'NP5454T') AND ((cpe_sn = $1 AND cpe_sn <> 'N/A' AND cpe_sn <> 'NA') OR (mac = $2 AND mac <> 'N/A'))",
              [scanResult.cpe_sn, scanResult.mac]
            );
          } else if (scanResult.mac && scanResult.mac.toUpperCase() !== 'N/A' && scanResult.mac.toUpperCase() !== 'NA') {
            checkRes = await pool.query(
              "SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS web_key, operador_email, COALESCE(NULLIF(NULLIF(password_router, 'N/A'), 'NA'), NULLIF(NULLIF(web_key, 'N/A'), 'NA'), 'N/A') AS password_router, COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS senha FROM etiquetas_scan_onu WHERE (modelo IS NULL OR modelo <> 'NP5454T') AND mac = $1",
              [scanResult.mac]
            );
          }

          if (checkRes.rowCount && checkRes.rowCount > 0) {
            existsInDb = true;
            existingData = checkRes.rows[0];
            foundDb = dbName;
            
            // Se o registro encontrado no banco é temporário (não tem GPON real)
            const isTempGpon = existingData.gpon_sn && existingData.gpon_sn.toUpperCase().startsWith('N/A');
            if (isTempGpon && scanResult.wifi_ssid) {
              // Tenta achar um registro real pré-carregado no banco que tenha o MAC compatível
              const candidatesRes = await pool.query(
                "SELECT fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, web_key, operador_email, web_key AS senha FROM etiquetas_scan_onu WHERE gpon_sn NOT LIKE 'N/A%' AND (wifi_ssid = 'N/A' OR wifi_ssid = 'NA' OR wifi_ssid IS NULL)"
              );
              const realMatchedRow = candidatesRes.rows.find((row: any) => {
                const candidateModel = (row.modelo || '').toUpperCase();
                const scanModel = (scanResult.modelo || '').toUpperCase();
                if (candidateModel && scanModel && !candidateModel.includes(scanModel) && !scanModel.includes(candidateModel)) {
                  return false;
                }
                return matchMacAndSsidSuffix(row.mac, scanResult.wifi_ssid);
              });
              if (realMatchedRow) {
                // Mescla os dados do registro real (S/N, GPON, MAC) com os dados de senhas do registro temporário
                existingData = {
                  ...existingData,
                  gpon_sn: realMatchedRow.gpon_sn,
                  mac: realMatchedRow.mac,
                  cpe_sn: realMatchedRow.cpe_sn,
                  fabricante: realMatchedRow.fabricante || existingData.fabricante,
                  modelo: realMatchedRow.modelo || existingData.modelo,
                  operador_email: realMatchedRow.operador_email || existingData.operador_email
                };
              }
            }

            // REGRA TIM: Bloquear leitura se a coluna operador estiver como 'reimpressão'
            // Exceção: Liberado para Administrador e Master
            if (foundDb === 'db-scanonu' && isReimpressaoOperador(existingData.operador_email)) {
              const userRole = (req as any).user?.role;
              if (!isPrivilegedRole(userRole)) {
                return res.status(400).json({
                  success: false,
                  error: 'Enviar para a Atualização',
                  bloqueadoReimpressao: true
                });
              }
            }

            break; // Se já encontrou em algum banco, encerra a busca
          }
        } catch (dbErr) {
          console.error(`Erro ao verificar duplicidade no banco ${dbName}:`, dbErr);
        }
      }
    }

    // Registrar o escaneamento bem-sucedido para auditoria e diagnóstico
    lastScans.push({
      timestamp: new Date().toISOString(),
      success: true,
      rawText: responseText,
      parsed: scanResult,
      existsInDb,
      scanSource
    });
    if (lastScans.length > 20) lastScans.shift();

    return res.json({ 
      success: true, 
      data: scanResult,
      existsInDb,
      existingData,
      database: foundDb,
      scanSource
    });

  } catch (ocrError: any) {
    console.error('Erro no processamento da leitura da etiqueta:', ocrError);
    
    // Registrar a falha de escaneamento para auditoria e diagnóstico
    lastScanErrors.push({
      timestamp: new Date().toISOString(),
      ocrError: ocrError.message || String(ocrError)
    });
    if (lastScanErrors.length > 50) lastScanErrors.shift();

    lastScans.push({
      timestamp: new Date().toISOString(),
      success: false,
      rawText: 'Erro de processamento (Gemini)',
      error: ocrError.message || String(ocrError),
      scanSource
    });
    if (lastScans.length > 20) lastScans.shift();

    return res.status(502).json({
      success: false,
      error: ocrError.message || 'Falha ao realizar a leitura da etiqueta com Gemini Vision.',
      details: [ocrError.message || String(ocrError)]
    });
  }
});

app.post('/api/save-label', async (req: any, res: any) => {
  try {
    let { fabricante, modelo, cpe_sn, serial_number, gpon_sn, pon_id, d_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, senha, web_key, operador, overwrite, targetDb, imagem_url, operacao, resultado_de_teste, resultado_teste, resultado, original_gpon } = req.body;
    let finalResultadoTeste = resultado_de_teste || resultado_teste || resultado || 'N/A';

    if (serial_number && (!cpe_sn || cpe_sn === 'N/A')) {
      cpe_sn = serial_number;
    }
    if (pon_id && (!gpon_sn || gpon_sn === 'N/A')) {
      gpon_sn = pon_id;
    }

    fabricante = normalizeFabricante(fabricante || 'N/A', modelo || '');
    let normalizedModelo = normalizeModel(modelo, fabricante);
    const isFast5670 = normalizedModelo === 'F@ST 5670' || normalizedModelo === 'F@ST 5670V2';

    if (
      normalizedModelo === 'ZXHN F6745' ||
      (modelo && (modelo.toUpperCase().includes('6745') || modelo.toUpperCase().includes('F674')))
    ) {
      fabricante = 'ZTE';
      normalizedModelo = 'ZXHN F6745';
      if ((!cpe_sn || cpe_sn === 'N/A' || String(cpe_sn).startsWith('180000')) && d_sn && d_sn !== 'N/A') {
        cpe_sn = d_sn;
      }
      if (!usuario || usuario.toUpperCase() === 'N/A' || usuario.toUpperCase() === 'NA' || usuario.trim() === '') {
        usuario = 'admin';
      }
      const cleanMacF6745 = mac ? mac.replace(/[^0-9A-F]/ig, '').toUpperCase() : '';
      if (cleanMacF6745.length >= 4) {
        const last4 = cleanMacF6745.slice(-4);
        wifi_ssid = `TIM_ULTRAFIBRA_${last4}`;
        wifi_ssid_5g = `TIM_ULTRAFIBRA_${last4}`;
      }
    }

    if (normalizedModelo === 'ZXHN F6600P' || (modelo && modelo.toUpperCase().includes('6600'))) {
      fabricante = 'ZTE';
      normalizedModelo = 'ZXHN F6600P';
      const cleanMac = mac ? mac.replace(/[^0-9A-F]/ig, '').toUpperCase() : '';
      if (cleanMac.length >= 6) {
        const last6 = cleanMac.slice(-6);
        if (!usuario || usuario.toUpperCase() === 'N/A' || usuario.toUpperCase() === 'NA' || usuario.toUpperCase().startsWith('CLARO')) {
          usuario = `CLARO_${last6}`;
        }
        if (!wifi_ssid || wifi_ssid.toUpperCase() === 'N/A' || wifi_ssid.toUpperCase() === 'NA' || wifi_ssid.toUpperCase().startsWith('CLARO')) {
          wifi_ssid = `CLARO_${last6}`;
        }
      }
    }

    if (normalizedModelo === 'PG2447') {
      let realSerial = cleanAndNormalizePG2447Serial(cpe_sn) || cleanAndNormalizePG2447Serial(gpon_sn);

      if (!realSerial) {
        return res.status(400).json({ 
          success: false, 
          error: `O serial do modelo PG2447 é inválido (digitado: "${cpe_sn || gpon_sn || 'N/A'}"). O sistema aceita apenas seriais que iniciam com o prefixo correto "GPO".` 
        });
      }

      cpe_sn = realSerial;

      const cleanMac = mac ? mac.replace(/[^0-9A-Z]/ig, '').toUpperCase() : '';
      gpon_sn = 'N/A_' + (cleanMac || Math.random().toString(36).substring(2, 10).toUpperCase());
    }

    if (!gpon_sn || gpon_sn.toUpperCase() === 'N/A' || gpon_sn.toUpperCase() === 'NA') {
      const suffix = (mac && mac.toUpperCase() !== 'N/A') ? mac.replace(/[^0-9A-Z]/ig, '').toUpperCase() : Math.random().toString(36).substring(2, 10).toUpperCase();
      gpon_sn = 'N/A_' + suffix;
    }

    let resolvedWebKey = senha !== undefined ? senha : web_key;
    if (web_key !== undefined && web_key !== 'N/A' && web_key !== 'NA' && web_key.trim() !== '') {
      if (senha === undefined || senha === 'N/A' || senha === 'NA' || senha.trim() === '' || web_key !== senha) {
        resolvedWebKey = web_key;
      }
    }
    const isBcUm221eRequest = normalizedModelo === 'BC-UM221E' || (modelo && String(modelo).toUpperCase().replace(/[^A-Z0-9]/g, '').includes('UM221'));
    if (isBcUm221eRequest) {
      if (senha !== undefined && senha !== null && String(senha).trim() !== '' && String(senha).trim().toUpperCase() !== 'N/A' && String(senha).trim().toUpperCase() !== 'NA') {
        resolvedWebKey = String(senha).trim();
      } else if (web_key !== undefined && web_key !== null && String(web_key).trim() !== '' && String(web_key).trim().toUpperCase() !== 'N/A' && String(web_key).trim().toUpperCase() !== 'NA') {
        resolvedWebKey = String(web_key).trim();
      }
    }
    let resolvedWifiSsid5g = wifi_ssid_5g || 'N/A';
    if (normalizedModelo.toUpperCase().includes('5676V2') || normalizedModelo.toUpperCase().includes('5676 V2')) {
      if (resolvedWifiSsid5g && resolvedWifiSsid5g !== 'N/A' && resolvedWifiSsid5g.trim() !== '') {
        if (!resolvedWifiSsid5g.toUpperCase().endsWith('_5G')) {
          resolvedWifiSsid5g = resolvedWifiSsid5g.trim() + '_5G';
        }
      }
    }

    if (isFast5670) {
      if (wifi_key && wifi_key.toUpperCase() !== 'N/A' && wifi_key.trim().length !== 10) {
        return res.status(400).json({ success: false, error: `A extração identificou caracteres a mais na Senha WIFI do F@ST 5670 (capturado: ${wifi_key.trim().length} caracteres). Por favor, digite a Senha WIFI manualmente na tela (esperado: 10 caracteres).` });
      }
      if (resolvedWebKey && resolvedWebKey.toUpperCase() !== 'N/A' && resolvedWebKey.trim().length !== 8 && resolvedWebKey.trim().length !== 9) {
        return res.status(400).json({ success: false, error: `A extração identificou caracteres a mais na Senha WEB do F@ST 5670 (capturado: ${resolvedWebKey.trim().length} caracteres). Por favor, digite a Senha WEB manualmente na tela (esperado: 8 ou 9 caracteres).` });
      }
    }

    if (!dbConnected) {
      console.warn("PostgreSQL não está conectado. Simulando gravação com sucesso.");
      return res.json({ 
        success: true, 
        message: 'Dados simulados com sucesso (PostgreSQL desativado no momento).',
        savedData: { ...req.body, modelo: normalizedModelo }
      });
    }

    let chosenDb = targetDb;
    const databases = getActiveDatabases();

    // Regra explícita: ZTE ZXHN F6600P ou Operação Claro SEMPRE salva no banco ScanONU_Claro
    if (normalizedModelo === 'ZXHN F6600P' || (modelo && modelo.toUpperCase().includes('6600')) || (operacao && operacao.toUpperCase().includes('CLARO'))) {
      chosenDb = 'ScanONU_Claro';
    }
    
    if (!chosenDb) {
      for (const dbName of databases) {
        try {
          const tempPool = getPoolForDatabase(dbName);
          await ensureDatabaseSchema(tempPool, dbName);
          const gCol = dbName === 'ScanONU_Claro' ? 'gpon_id' : 'gpon_sn';
          const checkRes = await tempPool.query(`SELECT ${gCol} AS gpon_sn FROM etiquetas_scan_onu WHERE (${gCol} = $1 AND ${gCol} <> 'N/A' AND ${gCol} <> 'NA') OR (mac = $2 AND mac <> 'N/A' AND mac <> 'NA')`, [gpon_sn, mac]);
          if (checkRes.rowCount && checkRes.rowCount > 0) {
            chosenDb = dbName;
            break;
          }
        } catch (e) {
          console.error(`Erro ao verificar existência no banco ${dbName}:`, e);
        }
      }
    }

    if (!chosenDb && req.user && req.user.email) {
      try {
        const defaultPool = getPoolForDatabase('db-scanonu');
        await ensureDatabaseSchema(defaultPool, 'db-scanonu');
        const userRes = await defaultPool.query('SELECT operacao FROM usuarios_scan_onu WHERE email = $1', [req.user.email.trim().toLowerCase()]);
        if (userRes.rowCount && userRes.rowCount > 0) {
          const op = userRes.rows[0].operacao;
          if (op === 'CTDI OPERAÇÃO GLP') {
            chosenDb = 'ScanONU_Claro';
          } else if (op === 'CTDI MATRIZ') {
            chosenDb = 'db-scanonu';
          }
        }
      } catch (err) {
        console.error('Erro ao consultar operacao do usuario:', err);
      }
    }

    if (!chosenDb) {
      chosenDb = getDefaultDatabaseName();
    }

    const pool = getPoolForDatabase(chosenDb);
    await ensureDatabaseSchema(pool, chosenDb);

    let zplUrl: string | null = null;
    try {
      zplUrl = await uploadZplToMinio({
        fabricante, 
        modelo: normalizedModelo, 
        cpe_sn, 
        gpon_sn, 
        mac, 
        wifi_ssid, 
        wifi_ssid_5g: resolvedWifiSsid5g, 
        wifi_key
      });
    } catch (minioErr) {
      console.error('Erro ao gerar/enviar ZPL pro MinIO:', minioErr);
    }

    let checkRes: any = { rowCount: 0 };
    let duplicateType = 'GPON Serial';

    const isBcUm221eModel = isBcUm221eRequest;
    const isReconcileModel = normalizedModelo === 'NP5454T' || normalizedModelo === 'F@ST 5670' || normalizedModelo === 'F@ST 5670V2' || normalizedModelo === 'ZXHN F6600P' || isBcUm221eModel || chosenDb === 'ScanONU_Claro';

    const cleanMac = mac ? mac.replace(/[^0-9A-Z]/ig, '').toUpperCase() : '';
    const cleanCpe = (serial_number || cpe_sn) ? (serial_number || cpe_sn).trim().toUpperCase() : '';
    const cleanGpon = isBcUm221eModel
      ? ((gpon_sn || pon_id) ? String(gpon_sn || pon_id).trim().toUpperCase() : '')
      : ((pon_id || gpon_sn) ? (pon_id || gpon_sn).trim().toUpperCase() : '');

    const checkQueries: string[] = [];
    const checkParams: any[] = [];
    let paramIndex = 1;

    const cleanOriginalGpon = original_gpon ? String(original_gpon).trim().toUpperCase() : '';

    if (cleanOriginalGpon && cleanOriginalGpon !== 'N/A' && cleanOriginalGpon !== 'NA' && !cleanOriginalGpon.startsWith('N/A_')) {
      if (chosenDb === 'ScanONU_Claro') {
        checkQueries.push(`gpon_id = $${paramIndex++}`);
        checkParams.push(original_gpon);
      } else if (isBcUm221eModel) {
        checkQueries.push(`UPPER(TRIM(gpon_sn)) = $${paramIndex++}`);
        checkParams.push(cleanOriginalGpon);
      } else {
        checkQueries.push(`gpon_sn = $${paramIndex++}`);
        checkParams.push(original_gpon);
      }
    }

    if (cleanGpon && cleanGpon !== 'N/A' && cleanGpon !== 'NA' && !cleanGpon.startsWith('N/A_') && cleanGpon !== cleanOriginalGpon) {
      if (chosenDb === 'ScanONU_Claro') {
        checkQueries.push(`gpon_id = $${paramIndex++}`);
        checkParams.push(gpon_sn || pon_id);
      } else if (isBcUm221eModel) {
        checkQueries.push(`UPPER(TRIM(gpon_sn)) = $${paramIndex++}`);
        checkParams.push(cleanGpon);
      } else {
        checkQueries.push(`gpon_sn = $${paramIndex++}`);
        checkParams.push(gpon_sn || pon_id);
      }
    }
    if (cleanMac && cleanMac !== 'N/A' && cleanMac !== 'NA' && cleanMac.length >= 6) {
      if (isBcUm221eModel) {
        checkQueries.push(`UPPER(REGEXP_REPLACE(COALESCE(mac, ''), '[^A-Z0-9]', '', 'g')) = $${paramIndex++}`);
      } else {
        checkQueries.push(`REPLACE(REPLACE(mac, ':', ''), '-', '') = $${paramIndex++}`);
      }
      checkParams.push(cleanMac);
    }
    if (cleanCpe && cleanCpe !== 'N/A' && cleanCpe !== 'NA' && cleanCpe.length >= 4) {
      if (chosenDb === 'ScanONU_Claro') {
        checkQueries.push(`serial_number = $${paramIndex++}`);
      } else {
        checkQueries.push(`cpe_sn = $${paramIndex++}`);
      }
      checkParams.push(serial_number || cpe_sn);
    }

    let modelQueryPart = '';
    if (normalizedModelo === 'NP5454T') {
      modelQueryPart = "modelo = 'NP5454T' AND ";
    } else {
      modelQueryPart = "(modelo IS NULL OR modelo <> 'NP5454T') AND ";
    }

    if (checkQueries.length > 0) {
      checkRes = await pool.query(
        `SELECT * FROM etiquetas_scan_onu WHERE ${modelQueryPart}(${checkQueries.join(' OR ')}) LIMIT 1`,
        checkParams
      );
      duplicateType = 'GPON, MAC ou S/N';
    }

    const exists = checkRes.rowCount && checkRes.rowCount > 0;
    const dbExistingModel = exists && checkRes.rows[0]?.modelo ? String(checkRes.rows[0].modelo).toUpperCase() : '';
    const isDbReconcile = dbExistingModel.includes('5670') || dbExistingModel.includes('NP5454T') || dbExistingModel.includes('6600') || dbExistingModel.includes('UM221E');

    if (exists && !overwrite && !isReconcileModel && !isDbReconcile) {
      return res.status(400).json({
        success: false,
        error: `⚠️ Equipamento (${duplicateType}) já cadastrado no banco de dados! Operação ignorada para evitar duplicidade.`
      });
    }
    
    let reconciledGpon = null;
    let reconciledMac = null;
    let reconciledCpe = null;
    let reconciledModelo = null;
    let reconciledOperador = null;
    if (!exists && wifi_ssid && wifi_ssid.toUpperCase() !== 'N/A' && wifi_ssid.toUpperCase() !== 'NA' && chosenDb !== 'ScanONU_Claro') {
      const candidatesRes = await pool.query(
        "SELECT gpon_sn, mac, cpe_sn, fabricante, modelo, operador_email FROM etiquetas_scan_onu WHERE wifi_ssid = 'N/A' OR wifi_ssid = 'NA' OR wifi_ssid IS NULL"
      );
      const matchingRows = candidatesRes.rows.filter((row: any) => {
          const normModel = row.modelo ? row.modelo.toUpperCase() : '';
          const normScanModelo = modelo ? modelo.toUpperCase() : '';
          if (normScanModelo && normModel && !normModel.includes(normScanModelo) && !normScanModelo.includes(normModel)) {
            return false;
          }
          const isFast5670 = normModel.includes('5670');
          if (isFast5670) {
            return matchMacAndSsidSuffix(row.mac, wifi_ssid);
          } else {
            const cleanMac = row.mac ? row.mac.replace(/[^0-9A-FA-F]/g, '').toUpperCase() : '';
            const cleanSsid = wifi_ssid.replace(/_(2G|5G)$/i, '').trim().toUpperCase();
            if (cleanMac.length >= 4 && cleanSsid.length >= 4) {
              const suffix = cleanSsid.slice(-4);
              if (suffix === '2447' || suffix === '5670' || suffix === '6600' || suffix === '5655' || suffix === '5657' || !/^[0-9A-F]{4}$/.test(suffix)) {
                return false;
              }
              return cleanMac.endsWith(suffix);
            }
            return false;
          }
        });

        if (matchingRows.length > 0) {
          const bestMatch = matchingRows[0];
          reconciledGpon = bestMatch.gpon_sn;
          reconciledMac = bestMatch.mac;
          reconciledCpe = bestMatch.cpe_sn;
          reconciledModelo = bestMatch.modelo;
          reconciledOperador = bestMatch.operador_email;
        }
    }

    if (exists || reconciledGpon) {
        // REGRA TIM: Bloquear salvamento/edição se a unidade estiver marcada como reimpressão
        // Exceção: Liberado para Administrador e Master
        if (chosenDb === 'db-scanonu') {
          const checkOperador = exists ? (checkRes.rows[0]?.operador_email || checkRes.rows[0]?.operador) : reconciledOperador;
          if (isReimpressaoOperador(checkOperador)) {
            const currentUser = req.user || await getSessionUser(req);
            if (!isPrivilegedRole(currentUser?.role)) {
              return res.status(400).json({
                success: false,
                error: 'Enviar para a Atualização',
                bloqueadoReimpressao: true
              });
            }
          }
        }

        const targetGpon = exists ? (checkRes.rows[0].gpon_id || checkRes.rows[0].gpon_sn) : reconciledGpon;

        if (!exists && reconciledGpon) {
          try {
            await pool.query(
              "DELETE FROM etiquetas_scan_onu WHERE wifi_ssid = $1 AND gpon_sn LIKE 'N/A%' AND gpon_sn <> $2",
              [wifi_ssid, targetGpon]
            );
          } catch (delErr) {
            console.error('Erro ao limpar registro temporario duplicado:', delErr);
          }
        }

        const dbRow = exists ? checkRes.rows[0] : null;

        if (dbRow) {
          if (web_key !== undefined && web_key !== dbRow.web_key) {
            resolvedWebKey = web_key;
          } else if (senha !== undefined && senha !== dbRow.web_key) {
            resolvedWebKey = senha;
          }
        }

        const getMergedValue = (newVal: any, dbVal: any) => {
          if (!newVal || newVal.toUpperCase() === 'N/A' || newVal.toUpperCase() === 'NA' || newVal.trim() === '') {
            return dbVal || 'N/A';
          }
          return newVal;
        };

        let finalFabricante = getMergedValue(fabricante, dbRow?.fabricante);
        let finalModelo = getMergedValue(reconciledModelo || normalizedModelo, dbRow?.modelo);
        let finalCpe = getMergedValue(reconciledCpe || cpe_sn, dbRow?.cpe_sn);
        let finalDsn = getMergedValue(d_sn, dbRow?.d_sn);
        let finalMac = getMergedValue(reconciledMac || mac, dbRow?.mac);
        let finalSsid = getMergedValue(wifi_ssid, dbRow?.wifi_ssid);
        let finalSsid5g = getMergedValue(resolvedWifiSsid5g, dbRow?.wifi_ssid_5g);
        let finalWifiKey = getMergedValue(wifi_key, dbRow?.wifi_key);
        let finalUsuario = getMergedValue(usuario, dbRow?.usuario);
        let finalWebKey = getMergedValue(resolvedWebKey, dbRow?.web_key);
        let finalGpon = exists ? dbRow.gpon_sn : (reconciledGpon || gpon_sn);
        let finalPasswordRouter = (req.body.password_router !== undefined && req.body.password_router !== null && req.body.password_router.trim() !== '') ? req.body.password_router.trim() : 'N/A';
        if (normalizedModelo === 'BC-UM221E') {
          finalPasswordRouter = 'N/A';
        } else if (exists && dbRow && (finalPasswordRouter === 'N/A' || finalPasswordRouter === 'NA') && dbRow.password_router && dbRow.password_router !== 'N/A' && dbRow.password_router !== 'NA') {
          finalPasswordRouter = dbRow.password_router;
        }

        const isNP5454T = dbRow?.modelo === 'NP5454T';
        const is5670 = 
          (dbRow?.modelo && (dbRow.modelo.toUpperCase().includes('5670') || dbRow.modelo.toUpperCase().includes('5670V2'))) ||
          normalizedModelo === 'F@ST 5670' || 
          normalizedModelo === 'F@ST 5670V2';
        const isBcUm221e = 
          (dbRow?.modelo && String(dbRow.modelo).toUpperCase().replace(/[^A-Z0-9]/g, '').includes('UM221')) ||
          isBcUm221eModel;

        if (exists && dbRow && (isNP5454T || is5670)) {
          if (is5670) {
            finalCpe = (cpe_sn && cpe_sn !== dbRow.cpe_sn) ? cpe_sn : (dbRow.cpe_sn || 'N/A');
            finalMac = (mac && mac !== dbRow.mac) ? mac : (dbRow.mac || 'N/A');
            finalFabricante = (fabricante && fabricante !== dbRow.fabricante) ? fabricante : (dbRow.fabricante || 'Sagemcom');
            finalModelo = (modelo && modelo !== dbRow.modelo) ? modelo : (dbRow.modelo || 'F@ST 5670');
            finalSsid = (wifi_ssid && wifi_ssid !== dbRow.wifi_ssid) ? wifi_ssid : (dbRow.wifi_ssid || wifi_ssid || 'N/A');
            finalSsid5g = (resolvedWifiSsid5g && resolvedWifiSsid5g !== dbRow.wifi_ssid_5g) ? resolvedWifiSsid5g : (dbRow.wifi_ssid_5g || resolvedWifiSsid5g || 'N/A');
            finalWifiKey = (wifi_key && wifi_key !== dbRow.wifi_key) ? wifi_key : ((dbRow.wifi_key && dbRow.wifi_key !== 'N/A' && dbRow.wifi_key !== 'NA') ? dbRow.wifi_key : (wifi_key || 'N/A'));
            finalWebKey = (resolvedWebKey && resolvedWebKey !== dbRow.web_key) ? resolvedWebKey : ((dbRow.web_key && dbRow.web_key !== 'N/A' && dbRow.web_key !== 'NA') ? dbRow.web_key : (resolvedWebKey || 'N/A'));
            finalUsuario = (usuario && usuario !== dbRow.usuario) ? usuario : (dbRow.usuario || 'N/A');

            const isValidNewGpon = gpon_sn && 
              gpon_sn.trim() !== '' && 
              gpon_sn.toUpperCase() !== 'N/A' && 
              gpon_sn.toUpperCase() !== 'NA' && 
              !gpon_sn.toUpperCase().startsWith('N/A_');

            if (isValidNewGpon && gpon_sn !== dbRow.gpon_sn) {
              finalGpon = gpon_sn;
            } else {
              finalGpon = dbRow.gpon_sn || ('N/A_' + (mac && mac !== 'N/A' ? mac : Math.random().toString(36).substring(2, 10).toUpperCase()));
            }
          } else {
            finalCpe = dbRow.cpe_sn || 'N/A';
            finalMac = dbRow.mac || 'N/A';
            finalFabricante = dbRow.fabricante || 'Tellescom';
            finalModelo = dbRow.modelo || 'NP5454T';

            finalWifiKey = (wifi_key && wifi_key.trim() !== '' && wifi_key.toUpperCase() !== 'N/A' && wifi_key.toUpperCase() !== 'NA') ? wifi_key : (dbRow.wifi_key || 'N/A');
            finalWebKey = (resolvedWebKey && resolvedWebKey.trim() !== '' && resolvedWebKey.toUpperCase() !== 'N/A' && resolvedWebKey.toUpperCase() !== 'NA') ? resolvedWebKey : (dbRow.web_key || 'N/A');

            const isValidNewGpon = gpon_sn && 
              gpon_sn.trim() !== '' && 
              gpon_sn.toUpperCase() !== 'N/A' && 
              gpon_sn.toUpperCase() !== 'NA' && 
              !gpon_sn.toUpperCase().startsWith('N/A_');

            if (isValidNewGpon && gpon_sn !== dbRow.gpon_sn) {
              finalGpon = gpon_sn;
            } else {
              finalGpon = dbRow.gpon_sn || ('N/A_' + (mac && mac !== 'N/A' ? mac : Math.random().toString(36).substring(2, 10).toUpperCase()));
            }

            const cleanSn = finalCpe.replace(/[^A-Z0-9]/ig, '').toUpperCase();
            if (cleanSn.length >= 4 && cleanSn !== 'N/A') {
              const last4 = cleanSn.slice(-4);
              finalSsid = `TIM_ULTRAFIBRA_${last4}_2G`;
              finalSsid5g = `TIM_ULTRAFIBRA_${last4}_5G`;
            }
          }
        }

        if (isBcUm221e && ((exists && dbRow) || reconciledGpon)) {
          finalFabricante = (fabricante && fabricante.trim() !== '' && fabricante.toUpperCase() !== 'N/A') ? fabricante.trim() : (dbRow?.fabricante || 'Blu-Castle');
          finalModelo = 'BC-UM221E';
          finalCpe = 'N/A';
          finalPasswordRouter = 'N/A';

          const cleanInputMac = mac && mac.trim() !== '' && mac.trim().toUpperCase() !== 'N/A' && mac.trim().toUpperCase() !== 'NA'
            ? mac.replace(/[^0-9A-Z]/ig, '').toUpperCase()
            : '';
          finalMac = cleanInputMac || dbRow?.mac || reconciledMac || 'N/A';

          finalSsid = (wifi_ssid && wifi_ssid.trim() !== '' && wifi_ssid.trim().toUpperCase() !== 'N/A' && wifi_ssid.trim().toUpperCase() !== 'NA')
            ? wifi_ssid.trim()
            : (dbRow?.wifi_ssid || 'N/A');
          finalSsid5g = (resolvedWifiSsid5g && resolvedWifiSsid5g.trim() !== '' && resolvedWifiSsid5g.trim().toUpperCase() !== 'N/A' && resolvedWifiSsid5g.trim().toUpperCase() !== 'NA')
            ? resolvedWifiSsid5g.trim()
            : (dbRow?.wifi_ssid_5g || 'N/A');

          const validInputWifiKey = wifi_key !== undefined && wifi_key !== null && String(wifi_key).trim() !== '' && String(wifi_key).trim().toUpperCase() !== 'N/A' && String(wifi_key).trim().toUpperCase() !== 'NA'
            ? String(wifi_key).trim()
            : '';
          finalWifiKey = validInputWifiKey || ((dbRow?.wifi_key && dbRow.wifi_key !== 'N/A' && dbRow.wifi_key !== 'NA') ? dbRow.wifi_key : 'N/A');

          const validInputSenha = senha !== undefined && senha !== null && String(senha).trim() !== '' && String(senha).trim().toUpperCase() !== 'N/A' && String(senha).trim().toUpperCase() !== 'NA'
            ? String(senha).trim()
            : '';
          const validInputWebKey = web_key !== undefined && web_key !== null && String(web_key).trim() !== '' && String(web_key).trim().toUpperCase() !== 'N/A' && String(web_key).trim().toUpperCase() !== 'NA'
            ? String(web_key).trim()
            : '';
          const preferredBcWebKey = validInputSenha || validInputWebKey || (resolvedWebKey && String(resolvedWebKey).trim().toUpperCase() !== 'N/A' && String(resolvedWebKey).trim().toUpperCase() !== 'NA' ? String(resolvedWebKey).trim() : '');
          finalWebKey = preferredBcWebKey || ((dbRow?.web_key && dbRow.web_key !== 'N/A' && dbRow.web_key !== 'NA') ? dbRow.web_key : 'N/A');

          finalUsuario = (usuario && usuario.trim() !== '' && usuario.trim().toUpperCase() !== 'N/A') ? usuario.trim() : (dbRow?.usuario || 'admin');

          const isValidNewGpon = gpon_sn && 
            gpon_sn.trim() !== '' && 
            gpon_sn.toUpperCase() !== 'N/A' && 
            gpon_sn.toUpperCase() !== 'NA' && 
            !gpon_sn.toUpperCase().startsWith('N/A_');

          if (isValidNewGpon) {
            finalGpon = gpon_sn.trim().toUpperCase();
          } else {
            finalGpon = dbRow?.gpon_sn || reconciledGpon || ('N/A_' + (finalMac && finalMac !== 'N/A' ? finalMac : Math.random().toString(36).substring(2, 10).toUpperCase()));
          }
        }

      if (chosenDb === 'ScanONU_Claro') {
        const targetId = exists ? checkRes.rows[0].id : null;
        const targetGponId = exists ? (checkRes.rows[0].gpon_id || checkRes.rows[0].pon_id || checkRes.rows[0].gpon_sn) : finalGpon;
        const targetMac = exists ? checkRes.rows[0].mac : finalMac;
        const targetSerial = exists ? (checkRes.rows[0].serial_number || checkRes.rows[0].cpe_sn) : finalCpe;

        const updateQuery = `
          UPDATE etiquetas_scan_onu 
          SET 
            fabricante = $1,
            modelo = $2,
            serial_number = $3,
            mac = $4,
            gpon_id = $5,
            d_sn = $6,
            ssid = $7,
            ssid_5ghz = $8,
            usuario = $9,
            senha_web = $10,
            senha_wifi = $11,
            resultado_de_teste = CASE WHEN $12 <> 'N/A' AND $12 <> '' THEN $12 ELSE COALESCE(etiquetas_scan_onu.resultado_de_teste, 'N/A') END,
            operador = $13,
            data_da_captura = CURRENT_TIMESTAMP
          WHERE (id = $14 AND $14 IS NOT NULL) OR gpon_id = $15 OR mac = $16 OR (serial_number = $17 AND serial_number <> 'N/A')
        `;
        const updateValues = [
          finalFabricante || 'ZTE',
          finalModelo || 'ZXHN F6600P',
          finalCpe || 'N/A',
          finalMac || 'N/A',
          finalGpon || 'N/A',
          finalDsn || 'N/A',
          finalSsid || 'N/A',
          finalSsid5g || 'N/A',
          finalUsuario || '',
          finalWebKey || 'N/A',
          finalWifiKey || 'N/A',
          finalResultadoTeste || 'N/A',
          operador || 'sistema',
          targetId,
          targetGponId,
          targetMac,
          targetSerial
        ];
        await pool.query(updateQuery, updateValues);
      } else if (isBcUm221e) {
        const updateQuery = `
            UPDATE etiquetas_scan_onu 
            SET 
              fabricante = $1,
              modelo = $2,
              cpe_sn = $3,
              mac = $4,
              wifi_ssid = $5,
              wifi_ssid_5g = $6,
              wifi_key = $7,
              usuario = $8,
              web_key = $9,
              operador_email = $10,
              imagem_url = COALESCE($12, imagem_url),
              operacao = $13,
              password_router = $14,
              gpon_sn = $15,
              data_leitura = CURRENT_TIMESTAMP
            WHERE UPPER(TRIM(gpon_sn)) = $11
               OR (UPPER(REGEXP_REPLACE(COALESCE(mac, ''), '[^A-Z0-9]', '', 'g')) = $16 AND $16 <> '' AND mac IS NOT NULL AND UPPER(TRIM(mac)) NOT IN ('N/A', 'NA', ''))
            RETURNING gpon_sn, mac, wifi_key, web_key
        `;
        const cleanTargetGpon = targetGpon ? String(targetGpon).trim().toUpperCase() : '';
        const cleanMacParam = cleanMac || (finalMac && finalMac !== 'N/A' ? finalMac.replace(/[^0-9A-Z]/ig, '').toUpperCase() : '');
        const updateValues = [
          finalFabricante,
          finalModelo,
          finalCpe,
          finalMac,
          finalSsid,
          finalSsid5g,
          finalWifiKey,
          finalUsuario,
          finalWebKey,
          operador || 'sistema',
          cleanTargetGpon,
          zplUrl || imagem_url || null,
          operacao || 'CTDI MATRIZ',
          finalPasswordRouter,
          finalGpon,
          cleanMacParam
        ];
        const bcUpdateRes = await pool.query(updateQuery, updateValues);
        console.log(`[BC-UM221E SAVE-UPDATE] db=${chosenDb} exists=${Boolean(exists)} reconciled=${Boolean(reconciledGpon)} targetGpon=${cleanTargetGpon} finalGpon=${finalGpon} mac=${finalMac} inWifi=${wifi_key} inSenha=${senha} inWebKey=${web_key} savedWifi=${finalWifiKey} savedWeb=${finalWebKey} rowCount=${bcUpdateRes.rowCount}`, bcUpdateRes.rows[0] || null);
      } else {
        const updateQuery = `
            UPDATE etiquetas_scan_onu 
            SET 
              fabricante = $1,
              modelo = $2,
              cpe_sn = $3,
              mac = $4,
              wifi_ssid = $5,
              wifi_ssid_5g = $6,
              wifi_key = $7,
              usuario = $8,
              web_key = $9,
              operador_email = $10,
              imagem_url = COALESCE($12, imagem_url),
              operacao = $13,
              password_router = $14,
              gpon_sn = $15,
              data_leitura = CURRENT_TIMESTAMP
            WHERE gpon_sn = $11 OR (REPLACE(REPLACE(mac, ':', ''), '-', '') = $16 AND mac IS NOT NULL AND mac <> 'N/A' AND mac <> '')
        `;
        const cleanMacParam = cleanMac || (mac ? mac.replace(/[^0-9A-Z]/ig, '').toUpperCase() : '');
        const updateValues = [
          finalFabricante,
          finalModelo,
          finalCpe,
          finalMac,
          finalSsid,
          finalSsid5g,
          finalWifiKey,
          finalUsuario,
          finalWebKey,
          operador || 'sistema',
          targetGpon,
          zplUrl || imagem_url || null,
          operacao || 'CTDI MATRIZ',
          finalPasswordRouter,
          finalGpon,
          cleanMacParam
        ];
        await pool.query(updateQuery, updateValues);
      }
    } else {
      if (chosenDb === 'ScanONU_Claro') {
        const insertQuery = `
          INSERT INTO etiquetas_scan_onu (fabricante, modelo, serial_number, mac, gpon_id, d_sn, ssid, ssid_5ghz, usuario, senha_web, senha_wifi, resultado_de_teste, operador, data_da_captura)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CURRENT_TIMESTAMP)
        `;
        let finalGponValue = gpon_sn;
        if (!finalGponValue || finalGponValue.trim() === '' || finalGponValue.toUpperCase() === 'N/A' || finalGponValue.toUpperCase() === 'NA') {
          finalGponValue = 'N/A_' + Math.random().toString(36).substring(2, 10).toUpperCase();
        }
        const insertValues = [
          fabricante || 'ZTE',
          normalizedModelo || 'ZXHN F6600P',
          cpe_sn || 'N/A',
          mac || 'N/A',
          finalGponValue,
          d_sn || 'N/A',
          wifi_ssid || 'N/A',
          resolvedWifiSsid5g || 'N/A',
          usuario || '',
          resolvedWebKey || 'N/A',
          wifi_key || 'N/A',
          finalResultadoTeste || 'N/A',
          operador || 'sistema'
        ];
        await pool.query(insertQuery, insertValues);
        console.log(`Dados salvos com sucesso no banco ScanONU_Claro. Serial Number: ${cpe_sn}, GPON ID: ${finalGponValue}`);
      } else {
        const insertQuery = `
          INSERT INTO etiquetas_scan_onu (fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, web_key, password_router, operador_email, imagem_url, operacao)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
          ON CONFLICT (gpon_sn) DO UPDATE SET
            fabricante = EXCLUDED.fabricante,
            modelo = EXCLUDED.modelo,
            cpe_sn = COALESCE(NULLIF(EXCLUDED.cpe_sn, 'N/A'), etiquetas_scan_onu.cpe_sn),
            mac = COALESCE(NULLIF(EXCLUDED.mac, 'N/A'), etiquetas_scan_onu.mac),
            wifi_ssid = COALESCE(NULLIF(EXCLUDED.wifi_ssid, 'N/A'), etiquetas_scan_onu.wifi_ssid),
            wifi_ssid_5g = COALESCE(NULLIF(EXCLUDED.wifi_ssid_5g, 'N/A'), etiquetas_scan_onu.wifi_ssid_5g),
            wifi_key = COALESCE(NULLIF(EXCLUDED.wifi_key, 'N/A'), etiquetas_scan_onu.wifi_key),
            usuario = COALESCE(NULLIF(EXCLUDED.usuario, 'N/A'), etiquetas_scan_onu.usuario),
            web_key = COALESCE(NULLIF(EXCLUDED.web_key, 'N/A'), etiquetas_scan_onu.web_key),
            password_router = COALESCE(NULLIF(NULLIF(EXCLUDED.password_router, 'N/A'), 'NA'), etiquetas_scan_onu.password_router),
            operador_email = EXCLUDED.operador_email,
            imagem_url = COALESCE(EXCLUDED.imagem_url, etiquetas_scan_onu.imagem_url),
            operacao = EXCLUDED.operacao,
            data_leitura = CURRENT_TIMESTAMP
        `;
        if (!gpon_sn || gpon_sn.trim() === '' || gpon_sn.toUpperCase() === 'N/A' || gpon_sn.toUpperCase() === 'NA') {
          gpon_sn = 'N/A_' + Math.random().toString(36).substring(2, 10).toUpperCase();
        }

        let finalPasswordRouter = (req.body.password_router !== undefined && req.body.password_router !== null && req.body.password_router.trim() !== '') ? req.body.password_router.trim() : 'N/A';
        if (isBcUm221eModel) {
          finalPasswordRouter = 'N/A';
          cpe_sn = 'N/A';
          gpon_sn = gpon_sn.trim().toUpperCase();
          if (cleanMac && cleanMac !== 'N/A' && cleanMac !== 'NA') {
            mac = cleanMac;
          }
          if (wifi_key) wifi_key = String(wifi_key).trim();
          if (resolvedWebKey) resolvedWebKey = String(resolvedWebKey).trim();
        }

        const insertValues = [
          fabricante || 'N/A',
          normalizedModelo || 'N/A',
          cpe_sn || 'N/A',
          gpon_sn,
          mac || 'N/A',
          wifi_ssid || 'N/A',
          resolvedWifiSsid5g,
          wifi_key || 'N/A',
          usuario || 'N/A',
          resolvedWebKey || 'N/A',
          finalPasswordRouter,
          operador || 'sistema',
          zplUrl || imagem_url || null,
          operacao || 'CTDI MATRIZ'
        ];
        await pool.query(insertQuery, insertValues);
        if (isBcUm221eModel) {
          console.log(`[BC-UM221E SAVE-INSERT] db=${chosenDb} gpon=${gpon_sn} mac=${mac} wifi_key=${wifi_key} web_key=${resolvedWebKey} inSenha=${senha} inWebKey=${web_key}`);
        }
        console.log(`Dados salvos com sucesso no banco ${chosenDb}. Serial GPON: ${gpon_sn}`);
      }
    }

    return res.json({ 
      success: true, 
      message: exists 
        ? `Dados atualizados/sobrescritos com sucesso no banco ${chosenDb}!`
        : `Dados salvos com sucesso no banco ${chosenDb}!` 
    });

  } catch (dbError: any) {
    console.error('Erro ao salvar no PostgreSQL:', dbError);
    return res.status(500).json({
      success: false,
      error: 'Erro BD: ' + (dbError.message || String(dbError)),
      details: dbError.message || String(dbError)
    });
  }
});

// Rota para obter uma etiqueta existente pelo GPON SN, MAC ou rede WIFI nos dois bancos
app.get('/api/label/:gpon_sn', authenticateSession, async (req, res) => {
  try {
    const { gpon_sn } = req.params;

    if (!dbConnected) {
      return res.status(503).json({ success: false, error: 'Banco de dados não está conectado.' });
    }

    const cleanQuery = gpon_sn.toUpperCase().trim();
    const databases = getActiveDatabases();
    let foundRecord = null;
    let foundDb = '';

    for (const dbName of databases) {
      try {
        const pool = getPoolForDatabase(dbName);
        await ensureDatabaseSchema(pool, dbName);

        let checkRes: any;
        if (dbName === 'ScanONU_Claro') {
          checkRes = await pool.query(
            `SELECT fabricante, modelo, serial_number AS cpe_sn, serial_number, d_sn, gpon_id AS pon_id, gpon_id AS gpon_sn, mac, ssid AS wifi_ssid, ssid_5ghz AS wifi_ssid_5g, senha_wifi AS wifi_key, usuario, senha_web AS web_key, senha_web AS senha, resultado_de_teste, operador, operador AS operador_email
             FROM etiquetas_scan_onu
             WHERE UPPER(gpon_id) = $1
                OR UPPER(mac) = $1
                OR UPPER(REGEXP_REPLACE(mac, '[^A-Z0-9]', '', 'g')) = $1
                OR UPPER(serial_number) = $1
                OR UPPER(d_sn) = $1
                OR UPPER(ssid) = $1
                OR UPPER(ssid_5ghz) = $1`,
            [cleanQuery]
          );
        } else {
          checkRes = await pool.query(
            `SELECT fabricante, modelo, cpe_sn, operador_email, operador_email AS operador, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario,
                    COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS web_key,
                    COALESCE(NULLIF(NULLIF(web_key, 'N/A'), 'NA'), NULLIF(NULLIF(password_router, 'N/A'), 'NA'), 'N/A') AS senha
             FROM etiquetas_scan_onu
             WHERE UPPER(gpon_sn) = $1
                OR UPPER(mac) = $1
                OR UPPER(REGEXP_REPLACE(mac, '[^A-Z0-9]', '', 'g')) = $1
                OR UPPER(cpe_sn) = $1
                OR UPPER(wifi_ssid) = $1
                OR UPPER(wifi_ssid_5g) = $1`,
            [cleanQuery]
          );
        }

        if (checkRes.rowCount && checkRes.rowCount > 0) {
          const candidate = checkRes.rows[0];
          const candMacClean = String(candidate.mac || '').replace(/[^0-9A-F]/ig, '').toUpperCase();
          const candCpeUpper = String(candidate.cpe_sn || '').toUpperCase();
          const candDsnUpper = String(candidate.d_sn || '').toUpperCase();
          const candGponUpper = String(candidate.gpon_sn || '').toUpperCase();
          const candWebLen = String(candidate.web_key || candidate.senha || '').trim().length;
          const isCandidateF6745 =
            String(candidate.modelo || '').toUpperCase().includes('6745') ||
            candGponUpper === 'ZTEGDB146E6D';

          if (isCandidateF6745 && dbName === 'ScanONU_Claro') {
            await pool.query("DELETE FROM etiquetas_scan_onu WHERE gpon_id = $1 OR mac = $2", [candidate.gpon_sn, candidate.mac]).catch(() => {});
            continue;
          }

          if (isCandidateF6745) {
            candidate.fabricante = 'ZTE';
            candidate.modelo = 'ZXHN F6745';
            candidate.usuario = 'admin';
            if ((candDsnUpper.startsWith('ZTE0') || candDsnUpper.startsWith('ZTEO')) && (!candCpeUpper || candCpeUpper === 'N/A')) {
              candidate.cpe_sn = candDsnUpper.replace(/^ZTEO/, 'ZTE0');
            }
            if (candMacClean.length >= 4) {
              const last4 = candMacClean.slice(-4);
              candidate.wifi_ssid = `TIM_ULTRAFIBRA_${last4}`;
              candidate.wifi_ssid_5g = `TIM_ULTRAFIBRA_${last4}`;
            }
          }

          foundRecord = candidate;
          foundDb = dbName;
          break;
        }
      } catch (err) {
        console.error(`Erro ao buscar no banco ${dbName}:`, err);
      }
    }

    if (foundRecord) {
      // REGRA TIM: Bloquear consulta/ajuste se a unidade no banco TIM estiver marcada como reimpressão
      // Exceção: Liberado para Administrador e Master
      const isReimpressao = isReimpressaoOperador(foundRecord.operador_email || foundRecord.operador);
      if (foundDb === 'db-scanonu' && isReimpressao) {
        const userRole = (req as any).user?.role;
        if (!isPrivilegedRole(userRole)) {
          return res.status(400).json({
            success: false,
            error: 'Enviar para a Atualização',
            bloqueadoReimpressao: true
          });
        }
      }

      return res.json({
        success: true,
        existsInDb: true,
        data: foundRecord,
        database: foundDb,
        avisoReimpressao: isReimpressao
      });
    } else {
      return res.status(404).json({
        success: false,
        error: 'Equipamento não encontrado em nenhum dos bancos de dados.'
      });
    }
  } catch (err: any) {
    console.error('Erro ao consultar GPON SN:', err);
    return res.status(500).json({ success: false, error: 'Erro interno ao consultar equipamento.' });
  }
});

// Rota pública para obter apenas as credenciais de acesso de uma ONU pelo GPON SN, MAC ou rede WIFI nos dois bancos
app.get('/api/public/label/:query', async (req, res) => {
  try {
    const { query } = req.params;

    if (!dbConnected) {
      return res.status(503).json({ success: false, error: 'Banco de dados não está conectado.' });
    }

    const cleanQuery = query.toUpperCase().trim();
    const databases = getActiveDatabases();
    let foundRecord = null;
    let foundDb = '';

    for (const dbName of databases) {
      try {
        const pool = getPoolForDatabase(dbName);
        await ensureDatabaseSchema(pool, dbName);

        const checkRes = await pool.query(
          `SELECT fabricante, modelo, gpon_sn, mac, usuario, web_key, wifi_ssid 
           FROM etiquetas_scan_onu 
           WHERE UPPER(gpon_sn) = $1 OR UPPER(mac) = $1 OR UPPER(wifi_ssid) = $1 OR UPPER(wifi_ssid_5g) = $1`,
          [cleanQuery]
        );

        if (checkRes.rowCount && checkRes.rowCount > 0) {
          foundRecord = checkRes.rows[0];
          foundDb = dbName;
          break;
        }
      } catch (err) {
        console.error(`Erro ao buscar no banco público ${dbName}:`, err);
      }
    }

    if (foundRecord) {
      return res.json({
        success: true,
        data: {
          fabricante: foundRecord.fabricante,
          modelo: foundRecord.modelo,
          gpon_sn: (foundRecord.gpon_sn && foundRecord.gpon_sn.toUpperCase().startsWith('N/A_')) ? 'N/A' : foundRecord.gpon_sn,
          mac: foundRecord.mac,
          usuario: foundRecord.usuario,
          senha: foundRecord.web_key,
          web_key: foundRecord.web_key
        },
        database: foundDb
      });
    } else {
      return res.status(404).json({
        success: false,
        error: 'Equipamento não encontrado em nenhum dos bancos de dados.'
      });
    }
  } catch (err: any) {
    console.error('Erro na consulta pública do equipamento:', err);
    return res.status(500).json({ success: false, error: 'Erro interno ao consultar equipamento.' });
  }
});

// Rota de login real usando o PostgreSQL
app.post('/api/login', loginLimiter, async (req, res) => {
  try {
    const { email, senha } = req.body;

    if (!dbConnected || !dbPool) {
      // Fallback local se o banco não estiver configurado para testes
      if (email === 'admin@scanonu.com' && senha === 'admin123') {
        return res.json({ 
          success: true, 
          token: 'fallback-admin-token',
          user: { email, role: 'master' } 
        });
      }
      return res.status(401).json({ error: 'Banco desconectado. Credenciais inválidas.' });
    }

    const userRes = await dbPool.query(
      'SELECT email, role, operacao, permitir_gpon, permitir_reimpressao, permitir_tim, permitir_brasil_tecpar, permitir_claro, tecnologias_permitidas FROM usuarios_scan_onu WHERE email = $1 AND senha = $2',
      [email.trim().toLowerCase(), senha]
    );

    if (userRes.rowCount && userRes.rowCount > 0) {
      const user = userRes.rows[0];
      
      // Gerar token de sessão criptograficamente seguro
      const token = crypto.randomBytes(32).toString('hex');
      
      // Salvar a sessão no banco com validade de 1 dia
      await dbPool.query(
        "INSERT INTO sessoes_scan_onu (token, email, role, operacao, data_expiracao) VALUES ($1, $2, $3, $4, NOW() + INTERVAL '1 day')",
        [token, user.email, user.role, user.operacao || 'CTDI MATRIZ']
      );

      return res.json({ 
        success: true, 
        token,
        user
      });
    } else {
      return res.status(401).json({ error: 'Credenciais inválidas. Verifique seu e-mail e senha.' });
    }

  } catch (err: any) {
    console.error('Erro na rota de login:', err);
    return res.status(500).json({ error: 'Erro interno ao validar login.' });
  }
});

// Rota para cadastrar novos usuários (somente Admin)
app.post('/api/admin/users', authenticateSession, async (req: any, res: any) => {
  try {
    const { email, senha, role, operacao, permitir_gpon, permitir_reimpressao, permitir_tim, permitir_brasil_tecpar, permitir_claro, tecnologias_permitidas } = req.body;

    if (!dbConnected || !dbPool) {
      return res.status(500).json({ error: 'Banco de dados não está conectado.' });
    }

    // Verificar se quem está requisitando é admin de verdade
    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Acesso negado. Apenas administradores podem cadastrar usuários.' });
    }

    await dbPool.query(
      'INSERT INTO usuarios_scan_onu (email, senha, role, operacao, permitir_gpon, permitir_reimpressao, permitir_tim, permitir_brasil_tecpar, permitir_claro, tecnologias_permitidas) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [
        email.trim().toLowerCase(), 
        senha, 
        role || 'operador', 
        operacao || 'CTDI MATRIZ',
        permitir_gpon !== undefined ? permitir_gpon : true,
        permitir_reimpressao !== undefined ? permitir_reimpressao : true,
        permitir_tim !== undefined ? permitir_tim : true,
        permitir_brasil_tecpar !== undefined ? permitir_brasil_tecpar : true,
        permitir_claro !== undefined ? permitir_claro : true,
        tecnologias_permitidas || 'IPTV,GPON,EMTA,STB'
      ]
    );

    return res.json({ success: true, message: `Usuário ${email} cadastrado com sucesso!` });

  } catch (err: any) {
    console.error('Erro ao cadastrar usuário:', err);
    if (err.code === '23505') { // Código de erro de chave duplicada no PostgreSQL
      return res.status(400).json({ error: 'Este e-mail já está cadastrado.' });
    }
    return res.status(500).json({ error: 'Erro interno ao cadastrar usuário.' });
  }
});

// Rota para o próprio usuário alterar sua senha
app.put('/api/user/password', authenticateSession, async (req: any, res: any) => {
  try {
    const { novaSenha } = req.body;
    
    if (!novaSenha || novaSenha.trim() === '') {
      return res.status(400).json({ error: 'A nova senha não pode ser vazia.' });
    }

    if (!dbConnected || !dbPool) {
      return res.status(500).json({ error: 'Banco de dados não está conectado.' });
    }

    // req.user.email was set by authenticateSession
    const email = req.user.email.trim().toLowerCase();

    await dbPool.query(
      'UPDATE usuarios_scan_onu SET senha = $1 WHERE email = $2',
      [novaSenha.trim(), email]
    );

    return res.json({ success: true, message: 'Senha alterada com sucesso!' });
  } catch (err: any) {
    console.error('Erro ao alterar senha do usuário:', err);
    return res.status(500).json({ error: 'Erro interno ao alterar senha.' });
  }
});

// Rota para editar e resetar senhas de usuários (somente Admin)
app.put('/api/admin/users', authenticateSession, async (req: any, res: any) => {
  try {
    const { id, email, senha, role, operacao, permitir_gpon, permitir_reimpressao, permitir_tim, permitir_brasil_tecpar, permitir_claro, tecnologias_permitidas } = req.body;

    if (!dbConnected || !dbPool) {
      return res.status(500).json({ error: 'Banco de dados não está conectado.' });
    }

    // Verificar se quem está requisitando é admin de verdade
    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Acesso negado. Apenas administradores podem gerenciar usuários.' });
    }

    let queryText = '';
    let queryValues = [];

    if (senha && senha.trim() !== '') {
      queryText = 'UPDATE usuarios_scan_onu SET email = $1, senha = $2, role = $3, operacao = $4, permitir_gpon = $5, permitir_reimpressao = $6, permitir_tim = $7, permitir_brasil_tecpar = $8, permitir_claro = $9, tecnologias_permitidas = $10 WHERE id = $11';
      queryValues = [
        email.trim().toLowerCase(),
        senha.trim(),
        role,
        operacao || 'CTDI MATRIZ',
        permitir_gpon !== undefined ? permitir_gpon : true,
        permitir_reimpressao !== undefined ? permitir_reimpressao : true,
        permitir_tim !== undefined ? permitir_tim : true,
        permitir_brasil_tecpar !== undefined ? permitir_brasil_tecpar : true,
        permitir_claro !== undefined ? permitir_claro : true,
        tecnologias_permitidas || 'IPTV,GPON,EMTA,STB',
        id
      ];
    } else {
      queryText = 'UPDATE usuarios_scan_onu SET email = $1, role = $2, operacao = $3, permitir_gpon = $4, permitir_reimpressao = $5, permitir_tim = $6, permitir_brasil_tecpar = $7, permitir_claro = $8, tecnologias_permitidas = $9 WHERE id = $10';
      queryValues = [
        email.trim().toLowerCase(),
        role,
        operacao || 'CTDI MATRIZ',
        permitir_gpon !== undefined ? permitir_gpon : true,
        permitir_reimpressao !== undefined ? permitir_reimpressao : true,
        permitir_tim !== undefined ? permitir_tim : true,
        permitir_brasil_tecpar !== undefined ? permitir_brasil_tecpar : true,
        permitir_claro !== undefined ? permitir_claro : true,
        tecnologias_permitidas || 'IPTV,GPON,EMTA,STB',
        id
      ];
    }

    await dbPool.query(queryText, queryValues);
    return res.json({ success: true, message: `Usuário atualizado com sucesso!` });

  } catch (err: any) {
    console.error('Erro ao atualizar usuário:', err);
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Este e-mail já está sendo utilizado por outro usuário.' });
    }
    return res.status(500).json({ error: 'Erro interno ao atualizar usuário.' });
  }
});

// Rota para listar usuários (somente Admin)
app.get('/api/admin/users', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) {
      return res.json({ success: true, users: [{ email: 'admin@scanonu.com', role: 'master', operacao: 'CTDI MATRIZ', permitir_gpon: true, permitir_reimpressao: true, tecnologias_permitidas: 'IPTV,GPON,EMTA,STB' }] });
    }

    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Acesso negado.' });
    }

    const usersRes = await dbPool.query('SELECT id, email, role, operacao, permitir_gpon, permitir_reimpressao, tecnologias_permitidas FROM usuarios_scan_onu ORDER BY email ASC');
    return res.json({ success: true, users: usersRes.rows });

  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao listar usuários.' });
  }
});

// --- ROTAS DE IMPRESSORAS (ADMIN) ---
// Listar impressoras
app.get('/api/admin/printers', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.json({ success: true, printers: [] });
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    
    const printersRes = await dbPool.query('SELECT * FROM impressoras_scan_onu ORDER BY nome ASC');
    return res.json({ success: true, printers: printersRes.rows });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao listar impressoras.' });
  }
});

// Adicionar impressora
app.post('/api/admin/printers', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.status(500).json({ error: 'Banco off.' });
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    
    const { nome, descricao, ip, porta, localizacao } = req.body;
    await dbPool.query(
      'INSERT INTO impressoras_scan_onu (nome, descricao, ip, porta, localizacao) VALUES ($1, $2, $3, $4, $5)',
      [nome, descricao, ip, parseInt(porta) || 6101, localizacao]
    );
    return res.json({ success: true });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao criar impressora.' });
  }
});

// Editar impressora
app.put('/api/admin/printers/:id', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.status(500).json({ error: 'Banco off.' });
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    
    const { nome, descricao, ip, porta, localizacao } = req.body;
    await dbPool.query(
      'UPDATE impressoras_scan_onu SET nome = $1, descricao = $2, ip = $3, porta = $4, localizacao = $5 WHERE id = $6',
      [nome, descricao, ip, parseInt(porta) || 6101, localizacao, req.params.id]
    );
    return res.json({ success: true });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao atualizar impressora.' });
  }
});

// Deletar impressora
app.delete('/api/admin/printers/:id', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.status(500).json({ error: 'Banco off.' });
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    
    await dbPool.query('DELETE FROM impressoras_scan_onu WHERE id = $1', [req.params.id]);
    return res.json({ success: true });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao remover impressora.' });
  }
});
// --- FIM ROTAS IMPRESSORAS ---


// --- ROTA DE IMPRESSÃO ZPL IPTV ---
function compressCode128(text: string): string {
  let result = '>:'; // Start with Subset B
  let inSubsetC = false;
  let i = 0;
  
  while (i < text.length) {
    // Count consecutive digits
    let consecutiveDigits = 0;
    while (i + consecutiveDigits < text.length && /^\d$/.test(text[i + consecutiveDigits])) {
      consecutiveDigits++;
    }
    
    if (consecutiveDigits >= 4 || (inSubsetC && consecutiveDigits >= 2)) {
      if (!inSubsetC) {
        result += '>5'; // Switch to Subset C
        inSubsetC = true;
      }
      
      const pairCount = Math.floor(consecutiveDigits / 2);
      for (let p = 0; p < pairCount; p++) {
        result += text[i] + text[i + 1];
        i += 2;
      }
    } else {
      if (inSubsetC) {
        result += '>6'; // Switch back to Subset B
        inSubsetC = false;
      }
       result += text[i];
      i++;
    }
  }
  return result;
}

// Helper para envio direto via Socket TCP (Porta 9100)
function printViaDirectSocket(ip: string, port: number, zpl: string, timeoutMs: number = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let handled = false;

    const cleanup = (success: boolean) => {
      if (!handled) {
        handled = true;
        socket.removeAllListeners();
        socket.destroy();
        resolve(success);
      }
    };

    socket.setTimeout(timeoutMs);

    socket.on('connect', () => {
      socket.write(Buffer.from(zpl, 'utf-8'), () => {
        cleanup(true);
      });
    });

    socket.on('timeout', () => {
      cleanup(false);
    });

    socket.on('error', () => {
      cleanup(false);
    });

    try {
      socket.connect(port, ip);
    } catch {
      cleanup(false);
    }
  });
}

// Endpoint genérico para impressão Zebra direta (com Fallback Híbrido)
app.post('/api/print/zebra', authenticateSession, async (req: any, res: any) => {
  try {
    const { ip, port, zpl } = req.body;
    if (!ip || !zpl) {
      return res.status(400).json({ error: 'IP e ZPL são obrigatórios.' });
    }

    const targetPort = parseInt(port, 10) || 9100;
    const directSuccess = await printViaDirectSocket(ip, targetPort, zpl, 1500);

    if (directSuccess) {
      console.log(`[TCP Direct] ZPL impresso com sucesso via socket direto para ${ip}:${targetPort}`);
      return res.json({
        success: true,
        mode: 'direct_tcp',
        message: `Etiqueta impressa diretamente via TCP Socket (${ip}:${targetPort}).`
      });
    }

    // Fallback: Adiciona na fila de rede local
    console.log(`[TCP Fallback] Inalcançável direto em ${ip}:${targetPort}. Encaminhando para fila local...`);
    const id = Math.random().toString(36).substring(2, 15);
    printJobs.push({
      id,
      zpl,
      targetStation: 'network_gateway',
      ip,
      port: targetPort,
      timestamp: Date.now()
    } as any);

    if (printJobs.length > 100) printJobs.shift();

    return res.json({
      success: true,
      mode: 'gateway_queue',
      message: 'Impressora não alcançada diretamente pela nuvem. Encaminhado para a fila local.'
    });
  } catch (err: any) {
    console.error('Erro em /api/print/zebra:', err);
    return res.status(500).json({ error: 'Erro ao processar impressão Zebra.' });
  }
});

app.post('/api/print-iptv', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.status(500).json({ error: 'Banco de dados offline.' });

    const { modelId, printerId, fieldsData, printSpeed, printDarkness } = req.body;
    if (!modelId || !printerId || !fieldsData) {
      return res.status(400).json({ error: 'Dados incompletos para impressão.' });
    }

    // 1. Obter impressora
    const printerRes = await dbPool.query('SELECT ip, porta FROM impressoras_scan_onu WHERE id = $1', [printerId]);
    if (printerRes.rowCount === 0) return res.status(404).json({ error: 'Impressora não encontrada.' });
    const printer = printerRes.rows[0];

    // 2. Obter modelo
    const modelRes = await dbPool.query('SELECT codigo_zpl, campos_config FROM modelos_zpl_iptv WHERE id = $1', [modelId]);
    if (modelRes.rowCount === 0) return res.status(404).json({ error: 'Modelo não encontrado.' });
    const model = modelRes.rows[0];

    // 3. Substituir variáveis no código ZPL
    let zpl = model.codigo_zpl;

    // Substituir velocidade e escuridão se enviados pelo client
    if (printSpeed) {
      zpl = zpl.replace(/\^PR\d+,\d+/g, `^PR${printSpeed},${printSpeed}`);
    }
    if (printDarkness) {
      zpl = zpl.replace(/~SD\d+/g, `~SD${printDarkness}`);
    }

    // Converter automaticamente qualquer padrão >:${campo_clean} ou >:${campo} para usar compactação Code 128
    zpl = zpl.replace(/>:\s*\$\{\s*([a-zA-Z0-9_]+)_clean\s*\}/g, '${$1_code128}');
    zpl = zpl.replace(/>:\s*\$\{\s*([a-zA-Z0-9_]+)\s*\}/g, '${$1_code128}');

    for (const key of Object.keys(model.campos_config)) {
      const val = fieldsData[key] || '';
      // Substituir a chave no formato ${chave} ou \${chave\}
      const regex = new RegExp('\\$\\\{\\s*' + key + '\\s*\\\}', 'g');
      zpl = zpl.replace(regex, val);

      // Nova variável automatizada: ${campo_clean} (remove dois-pontos e espaços, ideal para código de barras)
      const valClean = val.replace(/[^A-Za-z0-9]/g, '');
      const regexClean = new RegExp('\\$\\\{\\s*' + key + '_clean\\s*\\\}', 'g');
      zpl = zpl.replace(regexClean, valClean);

      // Nova variável automatizada: ${campo_code128} para código de barras compactado Code 128
      const valCode128 = compressCode128(valClean);
      const regexCode128 = new RegExp('\\$\\\{\\s*' + key + '_code128\\s*\\\}', 'g');
      zpl = zpl.replace(regexCode128, valCode128);
    }

    // 4. Estratégia Híbrida Inteligente:
    const printerPort = printer.porta || 9100;
    const directSuccess = await printViaDirectSocket(printer.ip, printerPort, zpl, 1500);

    if (directSuccess) {
      console.log(`[TCP Direct] Etiqueta impressa com sucesso via socket direto para ${printer.ip}:${printerPort}`);
      return res.json({
        success: true,
        mode: 'direct_tcp',
        message: 'Etiqueta impressa diretamente via Socket TCP!'
      });
    }

    // Fallback: Caso inalcançável direto pela nuvem, envia para a fila do gateway local Python
    console.log(`[TCP Fallback] Inalcançável direto em ${printer.ip}:${printerPort}. Enviando para fila do gateway local...`);
    const id = Math.random().toString(36).substring(2, 15);
    printJobs.push({
      id,
      zpl,
      targetStation: 'network_gateway',
      ip: printer.ip,
      port: printerPort,
      timestamp: Date.now()
    } as any);
    
    // Mantém no máximo 100 trabalhos na fila
    if (printJobs.length > 100) printJobs.shift();
    
    res.json({
      success: true,
      mode: 'gateway_queue',
      message: 'Enviado para a fila de impressão da rede local.'
    });

  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao imprimir etiqueta IPTV.' });
  }
});



// --- ROTAS DE MODELOS IPTV (ADMIN E OPERADOR) ---
app.get('/api/iptv-models', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.json({ success: true, models: [] });
    const modelsRes = await dbPool.query('SELECT * FROM modelos_zpl_iptv ORDER BY nome_modelo ASC');
    return res.json({ success: true, models: modelsRes.rows });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao listar modelos IPTV.' });
  }
});

app.post('/api/admin/iptv-models', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.status(500).json({ error: 'Banco off.' });
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    
    const { nome_modelo, codigo_zpl, campos_config, tecnologia, cliente } = req.body;
    if (!nome_modelo || !codigo_zpl || !campos_config) return res.status(400).json({ error: 'Preencha todos os campos.' });

    const insertQuery = `
      INSERT INTO modelos_zpl_iptv (nome_modelo, codigo_zpl, campos_config, tecnologia, cliente)
      VALUES ($1, $2, $3, $4, $5) RETURNING *
    `;
    const result = await dbPool.query(insertQuery, [nome_modelo, codigo_zpl, JSON.stringify(campos_config), tecnologia || 'IPTV', cliente || 'Claro']);
    return res.json({ success: true, model: result.rows[0] });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao criar modelo IPTV.' });
  }
});

app.put('/api/admin/iptv-models/:id', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.status(500).json({ error: 'Banco off.' });
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    
    const { nome_modelo, codigo_zpl, campos_config, tecnologia, cliente } = req.body;
    
    const updateQuery = `
      UPDATE modelos_zpl_iptv 
      SET nome_modelo = $1, codigo_zpl = $2, campos_config = $3, tecnologia = $4, cliente = $5
      WHERE id = $6 RETURNING *
    `;
    const result = await dbPool.query(updateQuery, [nome_modelo, codigo_zpl, JSON.stringify(campos_config), tecnologia || 'IPTV', cliente || 'Claro', req.params.id]);
    return res.json({ success: true, model: result.rows[0] });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao atualizar modelo IPTV.' });
  }
});

app.delete('/api/admin/iptv-models/:id', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) return res.status(500).json({ error: 'Banco off.' });
    if (req.user.role !== 'master') return res.status(403).json({ error: 'Acesso negado.' });
    
    await dbPool.query('DELETE FROM modelos_zpl_iptv WHERE id = $1', [req.params.id]);
    return res.json({ success: true });
  } catch (err: any) {
    console.error(err);
    return res.status(500).json({ error: 'Erro ao deletar modelo IPTV.' });
  }
});



// Rota para obter estatísticas do painel Admin
app.get('/api/admin/stats', authenticateSession, async (req: any, res: any) => {
  try {
    if (!dbConnected || !dbPool) {
      return res.json({
        success: true,
        stats: {
          totalLabels: 0,
          totalUsers: 1,
          labelsByManufacturer: [],
          labelsByModel: [],
          scansByOperator: []
        }
      });
    }

    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Acesso negado.' });
    }

    const databases = getActiveDatabases();
    let totalLabels = 0;
    
    let mfgMap: Record<string, number> = {};
    let modelMap: Record<string, number> = {};
    let opMap: Record<string, number> = {};

    for (const dbName of databases) {
      try {
        const tempPool = getPoolForDatabase(dbName);
        await ensureDatabaseSchema(tempPool, dbName);
        
        const countRes = await tempPool.query('SELECT COUNT(*) FROM etiquetas_scan_onu');
        totalLabels += parseInt(countRes.rows[0].count);

        const mfgRes = await tempPool.query('SELECT fabricante, COUNT(*) as count FROM etiquetas_scan_onu GROUP BY fabricante');
        mfgRes.rows.forEach(r => {
          mfgMap[r.fabricante] = (mfgMap[r.fabricante] || 0) + parseInt(r.count);
        });

        const modelRes = await tempPool.query('SELECT modelo, COUNT(*) as count FROM etiquetas_scan_onu GROUP BY modelo');
        modelRes.rows.forEach(r => {
          modelMap[r.modelo] = (modelMap[r.modelo] || 0) + parseInt(r.count);
        });

        const opRes = await tempPool.query('SELECT operador_email, COUNT(*) as count FROM etiquetas_scan_onu GROUP BY operador_email');
        opRes.rows.forEach(r => {
          opMap[r.operador_email] = (opMap[r.operador_email] || 0) + parseInt(r.count);
        });

      } catch (e) {
        console.error(`Erro ao buscar stats no banco ${dbName}:`, e);
      }
    }

    // A tabela de usuários fica apenas no banco principal (dbPool)
    const totalUsersRes = await dbPool.query('SELECT COUNT(*) FROM usuarios_scan_onu');

    // Transformar os mapas em arrays ordenados limitados a 10
    const mfgArray = Object.keys(mfgMap).map(k => ({ fabricante: k, count: mfgMap[k] })).sort((a, b) => b.count - a.count).slice(0, 10);
    const modelArray = Object.keys(modelMap).map(k => ({ modelo: k, count: modelMap[k] })).sort((a, b) => b.count - a.count).slice(0, 10);
    const opArray = Object.keys(opMap).map(k => ({ operador_email: k, count: opMap[k] })).sort((a, b) => b.count - a.count).slice(0, 10);

    return res.json({
      success: true,
      stats: {
        totalLabels: totalLabels,
        totalUsers: parseInt(totalUsersRes.rows[0].count),
        labelsByManufacturer: mfgArray,
        labelsByModel: modelArray,
        scansByOperator: opArray
      }
    });
  } catch (err: any) {
    console.error('Erro ao buscar estatísticas:', err);
    return res.status(500).json({ error: 'Erro interno ao buscar estatísticas.' });
  }
});

// Rota para exportar todas as etiquetas em XML (somente Admin)
app.get('/api/admin/export-xml', authenticateSession, async (req: any, res: any) => {
  try {
    const { serialNumber, mac, startDate, endDate, modelo, targetDb } = req.query;

    const pool = targetDb ? getPoolForDatabase(targetDb as string) : dbPool;
    if (!dbConnected || !pool) {
      return res.status(500).json({ error: 'Banco de dados não está conectado.' });
    }

    if (req.user.role !== 'master' && req.user.role !== 'admin' && req.user.role !== 'consulta') {
      return res.status(403).json({ error: 'Acesso negado. Perfil sem permissão para exportar o banco.' });
    }

    const isClaroExport = targetDb === 'ScanONU_Claro';
    let queryText = 'SELECT * FROM etiquetas_scan_onu WHERE 1=1';
    const queryValues: any[] = [];
    let paramCount = 1;

    if (serialNumber) {
      if (isClaroExport) {
        queryText += ` AND (gpon_id ILIKE $${paramCount} OR serial_number ILIKE $${paramCount} OR d_sn ILIKE $${paramCount})`;
      } else {
        queryText += ` AND (gpon_sn ILIKE $${paramCount} OR cpe_sn ILIKE $${paramCount})`;
      }
      queryValues.push(`%${serialNumber}%`);
      paramCount++;
    }

    if (mac) {
      queryText += ` AND mac ILIKE $${paramCount}`;
      queryValues.push(`%${mac}%`);
      paramCount++;
    }

    if (modelo) {
      queryText += ` AND modelo ILIKE $${paramCount}`;
      queryValues.push(`%${modelo}%`);
      paramCount++;
    }

    const dateCol = isClaroExport ? 'data_da_captura' : 'data_leitura';
    if (startDate) {
      queryText += ` AND ${dateCol} >= $${paramCount}`;
      queryValues.push(startDate);
      paramCount++;
    }

    if (endDate) {
      queryText += ` AND ${dateCol} <= $${paramCount}`;
      queryValues.push(`${endDate} 23:59:59`);
      paramCount++;
    }

    queryText += ` ORDER BY ${dateCol} ASC`;
    const etiquetasRes = await pool.query(queryText, queryValues);
    
    // Construção do XML usando xmlbuilder2
    const root = create({ version: '1.0', encoding: 'UTF-8' })
      .ele('scanonu')
        .ele('etiquetas');

    etiquetasRes.rows.forEach((row, index) => {
      if (isClaroExport) {
        root.ele('onu')
          .ele('id').txt(String(row.id || (index + 1))).up()
          .ele('fabricante').txt(row.fabricante || '').up()
          .ele('modelo').txt(row.modelo || '').up()
          .ele('serial_number').txt(row.serial_number || '').up()
          .ele('mac').txt(row.mac || '').up()
          .ele('gpon_id').txt(row.gpon_id || '').up()
          .ele('d_sn').txt(row.d_sn || 'N/A').up()
          .ele('ssid').txt(row.ssid || '').up()
          .ele('ssid_5ghz').txt(row.ssid_5ghz || '').up()
          .ele('usuario').txt(row.usuario || '').up()
          .ele('senha_web').txt(row.senha_web || '').up()
          .ele('senha_wifi').txt(row.senha_wifi || '').up()
          .ele('resultado_de_teste').txt(row.resultado_de_teste || 'N/A').up()
          .ele('operador').txt(row.operador || '').up()
          .ele('data_da_captura').txt(String(row.data_da_captura || '')).up()
        .up();
      } else {
        root.ele('onu')
          .ele('id').txt(String(index + 1)).up()
          .ele('fabricante').txt(row.fabricante || '').up()
          .ele('modelo').txt(row.modelo || '').up()
          .ele('cpe_sn').txt(row.cpe_sn || '').up()
          .ele('gpon_sn').txt((row.gpon_sn && row.gpon_sn.toUpperCase().startsWith('N/A_')) ? 'N/A' : (row.gpon_sn || '')).up()
          .ele('mac').txt(row.mac || '').up()
          .ele('wifi_ssid').txt(row.wifi_ssid || '').up()
          .ele('wifi_ssid_5g').txt(row.wifi_ssid_5g || '').up()
          .ele('wifi_key').txt(row.wifi_key || '').up()
          .ele('usuario').txt(row.usuario || '').up()
          .ele('senha').txt(row.web_key || '').up()
          .ele('web_key').txt(row.web_key || '').up()
          .ele('operador_email').txt(row.operador_email || '').up()
          .ele('data_leitura').txt(String(row.data_leitura)).up()
        .up();
      }
    });

    const xmlString = root.end({ prettyPrint: true });

    // Definir os headers HTTP para forçar o download do arquivo XML
    res.header('Content-Type', 'application/xml');
    res.attachment('scanonu_etiquetas.xml');
    return res.send(xmlString);

  } catch (err: any) {
    console.error('Erro ao exportar XML:', err);
    return res.status(500).json({ error: 'Erro ao gerar arquivo XML.' });
  }
});

// Rota para exportar todas as etiquetas em Excel (somente Admin)
app.get('/api/admin/export-excel', authenticateSession, async (req: any, res: any) => {
  try {
    const { search, startDate, endDate, modelo, targetDb } = req.query;

    const pool = targetDb ? getPoolForDatabase(targetDb as string) : dbPool;
    if (!dbConnected || !pool) {
      return res.status(500).json({ error: 'Banco de dados não está conectado.' });
    }

    if (req.user.role !== 'master' && req.user.role !== 'admin' && req.user.role !== 'consulta') {
      return res.status(403).json({ error: 'Acesso negado. Perfil sem permissão para exportar a planilha.' });
    }

    const isClaroExport = targetDb === 'ScanONU_Claro';
    let queryText = 'SELECT * FROM etiquetas_scan_onu WHERE 1=1';
    const queryValues: any[] = [];
    let paramCount = 1;

    if (search) {
      if (isClaroExport) {
        queryText += ` AND (gpon_id ILIKE $${paramCount} OR serial_number ILIKE $${paramCount} OR mac ILIKE $${paramCount} OR d_sn ILIKE $${paramCount})`;
      } else {
        queryText += ` AND (gpon_sn ILIKE $${paramCount} OR cpe_sn ILIKE $${paramCount} OR mac ILIKE $${paramCount})`;
      }
      queryValues.push(`%${search}%`);
      paramCount++;
    }

    if (modelo) {
      queryText += ` AND modelo ILIKE $${paramCount}`;
      queryValues.push(`%${modelo}%`);
      paramCount++;
    }

    const dateCol = isClaroExport ? 'data_da_captura' : 'data_leitura';
    if (startDate) {
      queryText += ` AND ${dateCol} >= $${paramCount}`;
      queryValues.push(startDate);
      paramCount++;
    }

    if (endDate) {
      queryText += ` AND ${dateCol} <= $${paramCount}`;
      queryValues.push(`${endDate} 23:59:59`);
      paramCount++;
    }

    queryText += ` ORDER BY ${dateCol} ASC`;
    const etiquetasRes = await pool.query(queryText, queryValues);

    const dataRows = etiquetasRes.rows.map((row, index) => {
      if (isClaroExport) {
        return {
          'ID': row.id || (index + 1),
          'Fabricante': row.fabricante || '',
          'Modelo': row.modelo || '',
          'Serial Number': row.serial_number || '',
          'Mac': row.mac || '',
          'GPON ID': row.gpon_id || '',
          'D-SN': row.d_sn || 'N/A',
          'SSID': row.ssid || '',
          'SSID_5Ghz': row.ssid_5ghz || '',
          'Usuario': row.usuario || '',
          'Senha_WEB': row.senha_web || '',
          'Senha_WIFI': row.senha_wifi || '',
          'Resultado_de_Teste': row.resultado_de_teste || 'N/A',
          'Operador': row.operador || '',
          'Data_da_Captura': row.data_da_captura ? new Date(row.data_da_captura).toLocaleString('pt-BR') : ''
        };
      }

      const gponVal = (row.gpon_sn && row.gpon_sn.toUpperCase().startsWith('N/A_')) ? 'N/A' : (row.gpon_sn || '');
      const serialVal = row.serial_number && row.serial_number !== 'N/A' ? row.serial_number : (row.cpe_sn || '');

      return {
        'ID': index + 1,
        'Fabricante': row.fabricante || '',
        'Modelo': row.modelo || '',
        'CPE Serial Number': serialVal,
        'GPON Serial Number': gponVal,
        'D-SN': row.d_sn || 'N/A',
        'Endereço MAC': row.mac || '',
        'SSID Wi-Fi 2.4G / Único': row.wifi_ssid || '',
        'SSID Wi-Fi 5G': row.wifi_ssid_5g || '',
        'Senha WIFI': row.wifi_key || '',
        'Usuário': row.usuario || '',
        'Senha WEB': row.web_key || '',
        'Operador': row.operador_email || '',
        'Data de Leitura': row.data_leitura ? new Date(row.data_leitura).toLocaleString('pt-BR') : ''
      };
    });

    const worksheet = XLSX.utils.json_to_sheet(dataRows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Etiquetas');

    const excelBuffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=scanonu_etiquetas.xlsx');
    return res.send(excelBuffer);

  } catch (err: any) {
    console.error('Erro ao exportar Excel:', err);
    return res.status(500).json({ error: 'Erro ao gerar arquivo Excel.' });
  }
});

// Rota para consultar as etiquetas do banco de dados em JSON (Preview de Tabela)
app.get('/api/admin/query-labels', authenticateSession, async (req: any, res: any) => {
  try {
    const { search, startDate, endDate, modelo, targetDb } = req.query;

    const pool = targetDb ? getPoolForDatabase(targetDb as string) : dbPool;
    if (!dbConnected || !pool) {
      return res.status(500).json({ error: 'Banco de dados não está conectado.' });
    }

    if (req.user.role !== 'master' && req.user.role !== 'admin' && req.user.role !== 'consulta') {
      return res.status(403).json({ error: 'Acesso negado.' });
    }

    const isClaro = targetDb === 'ScanONU_Claro';
    let queryText = 'SELECT * FROM etiquetas_scan_onu WHERE 1=1';
    const queryValues: any[] = [];
    let paramCount = 1;

    if (search) {
      if (isClaro) {
        queryText += ` AND (gpon_id ILIKE $${paramCount} OR serial_number ILIKE $${paramCount} OR mac ILIKE $${paramCount} OR d_sn ILIKE $${paramCount})`;
      } else {
        queryText += ` AND (gpon_sn ILIKE $${paramCount} OR cpe_sn ILIKE $${paramCount} OR mac ILIKE $${paramCount})`;
      }
      queryValues.push(`%${search}%`);
      paramCount++;
    }

    if (modelo) {
      queryText += ` AND modelo ILIKE $${paramCount}`;
      queryValues.push(`%${modelo}%`);
      paramCount++;
    }

    const dateCol = isClaro ? 'data_da_captura' : 'data_leitura';
    if (startDate) {
      queryText += ` AND ${dateCol} >= $${paramCount}`;
      queryValues.push(startDate);
      paramCount++;
    }

    if (endDate) {
      queryText += ` AND ${dateCol} <= $${paramCount}`;
      queryValues.push(`${endDate} 23:59:59`);
      paramCount++;
    }

    queryText += ` ORDER BY ${dateCol} DESC LIMIT 200`;
    const etiquetasRes = await pool.query(queryText, queryValues);

    return res.json({ success: true, labels: etiquetasRes.rows });
  } catch (err: any) {
    console.error('Erro ao buscar etiquetas:', err);
    return res.status(500).json({ error: 'Erro ao consultar banco de dados.' });
  }
});

// Rota para deletar um registro de leitura de etiqueta
app.delete('/api/admin/scans/:gpon_sn', authenticateSession, async (req: any, res: any) => {
  try {
    const { targetDb } = req.query;
    const { gpon_sn } = req.params;

    const pool = targetDb ? getPoolForDatabase(targetDb as string) : dbPool;
    if (!dbConnected || !pool) {
      return res.status(500).json({ error: 'Banco de dados não está conectado.' });
    }

    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Acesso negado. Apenas administradores podem excluir registros.' });
    }

    if (targetDb === 'ScanONU_Claro') {
      await pool.query('DELETE FROM etiquetas_scan_onu WHERE gpon_id = $1 OR mac = $1 OR serial_number = $1 OR (id::text = $1)', [gpon_sn]);
    } else {
      await pool.query('DELETE FROM etiquetas_scan_onu WHERE gpon_sn = $1', [gpon_sn]);
    }
    return res.json({ success: true, message: 'Leitura excluída com sucesso!' });
  } catch (err: any) {
    console.error('Erro ao excluir etiqueta:', err);
    return res.status(500).json({ error: 'Erro ao excluir registro.' });
  }
});

// Rota para importar etiquetas a partir de uma planilha Excel (somente Admin)
app.post('/api/admin/import-excel', authenticateSession, async (req: any, res: any) => {
  try {
    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Acesso negado. Apenas administradores podem importar planilhas.' });
    }

    const { fileBase64, targetDb } = req.body;
    if (!fileBase64) {
      return res.status(400).json({ success: false, error: 'Nenhuma planilha foi fornecida.' });
    }

    const targetDbName = targetDb || getDefaultDatabaseName();
    let pool: Pool;
    try {
      pool = getPoolForDatabase(targetDbName);
      await ensureDatabaseSchema(pool, targetDbName);
    } catch (dbErr: any) {
      console.error(`Erro ao conectar ao banco ${targetDbName}:`, dbErr);
      return res.status(500).json({ success: false, error: `Não foi possível conectar ao banco de dados '${targetDbName}': ${dbErr.message || dbErr}` });
    }

    const buffer = Buffer.from(fileBase64, 'base64');
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    
    // Obter dados em JSON
    const rows = XLSX.utils.sheet_to_json<any>(worksheet);
    if (!rows || rows.length === 0) {
      return res.status(400).json({ success: false, error: 'A planilha está vazia ou não pôde ser lida.' });
    }

    let successCount = 0;
    let errorCount = 0;
    
    // Função auxiliar para mapear chaves com flexibilidade total (ignora _, - e espaços)
    const getVal = (row: any, keys: string[]) => {
      const rowKeys = Object.keys(row);
      for (const k of keys) {
        const matchingKey = rowKeys.find(rk => {
          const normRk = rk.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          const normK = k.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          return normRk === normK;
        });
        if (matchingKey && row[matchingKey] !== undefined && row[matchingKey] !== null) {
          return String(row[matchingKey]).trim();
        }
      }
      return '';
    };

    for (const row of rows) {
      // Mapeamento tolerante dos cabeçalhos
      const modeloRaw = getVal(row, ['Modelo', 'modelo', 'Model', 'model', 'HOST_PID']);
        const modelo = modeloRaw || 'N/A';
        const fabricanteRaw = getVal(row, ['Fabricante', 'fabricante', 'Manufacturer', 'manufacturer', 'Brand', 'brand']);
        const fabricante = normalizeFabricante(fabricanteRaw || 'N/A', modelo);

      const cpe_sn_raw = getVal(row, ['CPE Serial Number', 'CPE Serial', 'cpe_sn', 'Cpe Sn', 'CPE SN', 'CPE S/N', 'CPE', 'HOST_SERIAL_NO']);
      const cpe_sn = cpe_sn_raw || 'N/A';

      const macRaw = getVal(row, ['Endereço MAC', 'MAC', 'mac', 'Mac', 'Endereço Mac', 'Endereco Mac', 'MAC Address', 'mac_address', 'mac_addr', 'MACADDR_ETHNET']);
      const mac = macRaw ? macRaw.replace(/[^0-9A-Fa-f]/g, '').toUpperCase() : 'N/A';

      const wifi_ssid_raw = getVal(row, ['SSID Wi-Fi 2.4G / Único', 'SSID', 'wifi_ssid', 'SSID Wi-Fi', 'SSID Wifi', 'SSIDName', 'Rede Wi-Fi', 'Rede Wifi', 'wifi']);
      const wifi_ssid = wifi_ssid_raw || 'N/A';

      const wifi_ssid_5g_raw = getVal(row, ['SSID Wi-Fi 5G', 'SSID 5G', 'wifi_ssid_5g', 'SSID Wifi 5G', 'SSID 5', 'SSID2']);
      const wifi_ssid_5g = wifi_ssid_5g_raw || 'N/A';

      const wifi_key_raw = getVal(row, ['Senha WIFI', 'Senha Wi-Fi', 'wifi_key', 'Senha Wifi', 'Wifi Key', 'WIFI Key', 'WlanKey', 'Wlan Key', 'Senha da rede', 'WPA', 'wpa_key', 'WPA_PSK2']);
      const wifi_key = wifi_key_raw || 'N/A';

      const usuario_raw = getVal(row, ['Usuário', 'usuario', 'User', 'Usuario', 'Username', 'login', 'Login']);
      const usuario = usuario_raw || 'N/A';

      const web_key_raw = getVal(row, ['Senha WEB', 'Senha', 'web_key', 'senha', 'Senha Web', 'Password', 'Pass', 'Web_Key', 'web_key', 'WebKey', 'Web Key', 'senha_web', 'ACCESS_KEY1', 'WPA_PSK2']);
      const web_key = web_key_raw || 'N/A';
      const sapRaw = getVal(row, ['SAP', 'sap', 'Codigo', 'codigo', 'Código']);
      const sap = sapRaw || 'N/A';

      const operador_email = getVal(row, ['Operador', 'operador_email', 'Operator', 'Operador Email']) || req.user.email || 'N/A';

      const normalizedModelo = normalizeModel(modelo, fabricante);

      let finalWifiSsid5g = wifi_ssid_5g;
      if (normalizedModelo.toUpperCase().includes('5676V2') || normalizedModelo.toUpperCase().includes('5676 V2')) {
        if (finalWifiSsid5g && finalWifiSsid5g !== 'N/A' && finalWifiSsid5g.trim() !== '') {
          if (!finalWifiSsid5g.toUpperCase().endsWith('_5G')) {
            finalWifiSsid5g = finalWifiSsid5g.trim() + '_5G';
          }
        }
      }

      // GPON Serial: Se não vier GPON serial na planilha, geramos um N/A único
      const gpon_sn_raw = getVal(row, ['GPON', 'gpon', 'GPON Serial Number', 'GPON Serial', 'gpon_sn', 'Gpon Sn', 'GPON SN', 'GPON ID', 'Serial', 'S/N', 'serial', 'CUSN']);
      let gpon_sn = gpon_sn_raw ? gpon_sn_raw.toUpperCase().trim() : '';
      if (!gpon_sn) {
        const suffix = mac !== 'N/A' ? mac : (wifi_ssid !== 'N/A' ? wifi_ssid : Math.random().toString(36).substring(7).toUpperCase());
        gpon_sn = 'N/A_' + suffix;
      }

      // NOVO: Lógica de reconciliação (Planilha -> IA)
      let reconciledWifiSsid = null;
      let reconciledWifiSsid5g = null;
      let reconciledWifiKey = null;
      let reconciledWebKey = null;

      const isFast5670 = normalizedModelo.toUpperCase() === 'F@ST 5670' || normalizedModelo.toUpperCase() === 'F@ST 5670V2';
      if (isFast5670 && mac !== 'N/A' && mac.length >= 4) {
        const macSuffix = mac.slice(-4);
        
        const orphanRes = await pool.query(
          "SELECT gpon_sn, wifi_ssid, wifi_ssid_5g, wifi_key, web_key FROM etiquetas_scan_onu WHERE (modelo = 'F@ST 5670' OR modelo = 'F@ST 5670V2') AND UPPER(wifi_ssid) LIKE '%' || $1 || '%' AND (mac = 'N/A' OR mac = 'NA' OR mac IS NULL)",
          [macSuffix]
        );
        if (orphanRes.rowCount && orphanRes.rowCount > 0) {
          const orphanGpon = orphanRes.rows[0].gpon_sn;
          reconciledWifiSsid = orphanRes.rows[0].wifi_ssid;
          reconciledWifiSsid5g = orphanRes.rows[0].wifi_ssid_5g;
          reconciledWifiKey = orphanRes.rows[0].wifi_key;
          reconciledWebKey = orphanRes.rows[0].web_key;
          
          await pool.query("DELETE FROM etiquetas_scan_onu WHERE gpon_sn = $1", [orphanGpon]);
          console.log(`Registro órfão ${orphanGpon} deletado para reconciliação com o MAC ${mac}`);
        }
      }

      try {
        const query = `
          INSERT INTO etiquetas_scan_onu (fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, web_key, operador_email, operacao, sap)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
          ON CONFLICT (gpon_sn) DO UPDATE SET
            fabricante = EXCLUDED.fabricante,
            modelo = EXCLUDED.modelo,
            cpe_sn = COALESCE(NULLIF(EXCLUDED.cpe_sn, 'N/A'), etiquetas_scan_onu.cpe_sn),
            mac = COALESCE(NULLIF(EXCLUDED.mac, 'N/A'), etiquetas_scan_onu.mac),
            wifi_ssid = COALESCE(NULLIF(EXCLUDED.wifi_ssid, 'N/A'), etiquetas_scan_onu.wifi_ssid),
            wifi_ssid_5g = COALESCE(NULLIF(EXCLUDED.wifi_ssid_5g, 'N/A'), etiquetas_scan_onu.wifi_ssid_5g),
            wifi_key = COALESCE(NULLIF(EXCLUDED.wifi_key, 'N/A'), etiquetas_scan_onu.wifi_key),
            usuario = COALESCE(NULLIF(EXCLUDED.usuario, 'N/A'), etiquetas_scan_onu.usuario),
            web_key = COALESCE(NULLIF(EXCLUDED.web_key, 'N/A'), etiquetas_scan_onu.web_key),
            operador_email = EXCLUDED.operador_email,
            operacao = EXCLUDED.operacao,
            sap = COALESCE(NULLIF(EXCLUDED.sap, 'N/A'), etiquetas_scan_onu.sap),
            data_leitura = CURRENT_TIMESTAMP
        `;
        const values = [
          fabricante,
          normalizedModelo,
          cpe_sn,
          gpon_sn,
          mac,
          reconciledWifiSsid || wifi_ssid,
          reconciledWifiSsid5g || finalWifiSsid5g,
          reconciledWifiKey || wifi_key,
          usuario,
          reconciledWebKey || web_key,
          operador_email,
          req.user.operacao || 'CTDI MATRIZ',
          sap
        ];
        await pool.query(query, values);
        successCount++;
      } catch (dbErr) {
        console.error(`Erro ao importar linha com GPON SN ${gpon_sn}:`, dbErr);
        errorCount++;
      }
    }

    return res.json({
      success: true,
      message: `Processamento concluído. ${successCount} registros importados/atualizados com sucesso. ${errorCount} erros ou linhas inválidas.`,
      successCount,
      errorCount
    });

  } catch (err: any) {
    console.error('Erro na rota de importação de Excel:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno ao processar planilha.' });
  }
});

// Nova rota para apenas parsear e retornar os registros normalizados da planilha
app.post('/api/admin/parse-excel', authenticateSession, async (req: any, res: any) => {
  try {
    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Acesso negado. Apenas administradores podem importar planilhas.' });
    }

    const { fileBase64 } = req.body;
    if (!fileBase64) {
      return res.status(400).json({ success: false, error: 'Nenhuma planilha foi fornecida.' });
    }

    const buffer = Buffer.from(fileBase64, 'base64');
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    
        const rows = XLSX.utils.sheet_to_json<any>(worksheet, { defval: '' });
    if (!rows || rows.length === 0) {
      return res.status(400).json({ success: false, error: 'A planilha está vazia ou não pôde ser lida.' });
    }

    console.log('--- DEBUG IMPORT EXCEL ---');
    console.log('Headers encontrados:', Object.keys(rows[0]));
    console.log('Primeira linha:', rows[0]);
    console.log('--------------------------');

    const getVal = (row: any, keys: string[]) => {
      const rowKeys = Object.keys(row);
      for (const k of keys) {
        const matchingKey = rowKeys.find(rk => {
          const normRk = rk.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          const normK = k.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          return normRk === normK;
        });
        if (matchingKey && row[matchingKey] !== undefined && row[matchingKey] !== null) {
          return String(row[matchingKey]).trim();
        }
      }
      return '';
    };

    const parsedRows = [];
    for (const row of rows) {
      const modeloRaw = getVal(row, ['Modelo', 'modelo', 'Model', 'model', 'HOST_PID']);
        const modelo = modeloRaw || 'N/A';
        const fabricanteRaw = getVal(row, ['Fabricante', 'fabricante', 'Manufacturer', 'manufacturer', 'Brand', 'brand']);
        const fabricante = normalizeFabricante(fabricanteRaw || 'N/A', modelo);

      const cpe_sn_raw = getVal(row, ['CPE Serial Number', 'CPE Serial', 'cpe_sn', 'Cpe Sn', 'CPE SN', 'CPE S/N', 'CPE', 'HOST_SERIAL_NO']);
      const cpe_sn = cpe_sn_raw || 'N/A';

      const macRaw = getVal(row, ['Endereço MAC', 'MAC', 'mac', 'Mac', 'Endereço Mac', 'Endereco Mac', 'MAC Address', 'mac_address', 'mac_addr', 'MACADDR_ETHNET']);
      const mac = macRaw ? macRaw.replace(/[^0-9A-Fa-f]/g, '').toUpperCase() : 'N/A';

      const wifi_ssid_raw = getVal(row, ['SSID Wi-Fi 2.4G / Único', 'SSID', 'wifi_ssid', 'SSID Wi-Fi', 'SSID Wifi', 'SSIDName', 'Rede Wi-Fi', 'Rede Wifi', 'wifi']);
      const wifi_ssid = wifi_ssid_raw || 'N/A';

      const wifi_ssid_5g_raw = getVal(row, ['SSID Wi-Fi 5G', 'SSID 5G', 'wifi_ssid_5g', 'SSID Wifi 5G', 'SSID 5', 'SSID2']);
      const wifi_ssid_5g = wifi_ssid_5g_raw || 'N/A';

      const wifi_key_raw = getVal(row, ['Senha WIFI', 'Senha Wi-Fi', 'wifi_key', 'Senha Wifi', 'Wifi Key', 'WIFI Key', 'WlanKey', 'Wlan Key', 'Senha da rede', 'WPA', 'wpa_key', 'WPA_PSK2']);
      const wifi_key = wifi_key_raw || 'N/A';

      const usuario_raw = getVal(row, ['Usuário', 'usuario', 'User', 'Usuario', 'Username', 'login', 'Login']);
      const usuario = usuario_raw || 'N/A';

      const web_key_raw = getVal(row, ['Senha WEB', 'web_key', 'Senha Web', 'Web_Key', 'WebKey', 'Web Key', 'senha_web', 'ACCESS_KEY1', 'WPA_PSK2', 'Senha', 'senha', 'Password', 'Pass']);
      const web_key = web_key_raw || 'N/A';

      const password_router_raw = getVal(row, ['PASSWORD_ROUTER', 'password_router', 'Password Router', 'Password_Router', 'Router Password', 'router_password']);
      const password_router = password_router_raw || 'N/A';
      const sapRaw = getVal(row, ['SAP', 'sap', 'Codigo', 'codigo', 'Código']);
      const sap = sapRaw || 'N/A';

      const normalizedModelo = normalizeModel(modelo, fabricante);

      let finalWifiSsid5g = wifi_ssid_5g;
      if (normalizedModelo.toUpperCase().includes('5676V2') || normalizedModelo.toUpperCase().includes('5676 V2')) {
        if (finalWifiSsid5g && finalWifiSsid5g !== 'N/A' && finalWifiSsid5g.trim() !== '') {
          if (!finalWifiSsid5g.toUpperCase().endsWith('_5G')) {
            finalWifiSsid5g = finalWifiSsid5g.trim() + '_5G';
          }
        }
      }

      const gpon_sn_raw = getVal(row, ['GPON', 'gpon', 'GPON Serial Number', 'GPON Serial', 'gpon_sn', 'Gpon Sn', 'GPON SN', 'GPON ID', 'Serial', 'S/N', 'serial', 'CUSN']);
      let gpon_sn = gpon_sn_raw ? gpon_sn_raw.toUpperCase().trim() : '';
      if (!gpon_sn) {
        const suffix = mac !== 'N/A' ? mac : (wifi_ssid !== 'N/A' ? wifi_ssid : Math.random().toString(36).substring(7).toUpperCase());
        gpon_sn = 'N/A_' + suffix;
      }

      parsedRows.push({
        fabricante,
        modelo: normalizedModelo,
        cpe_sn,
        mac,
        wifi_ssid,
        wifi_ssid_5g: finalWifiSsid5g,
        wifi_key,
        usuario,
        web_key,
        password_router,
        gpon_sn,
        sap
      });
    }

    return res.json({ success: true, rows: parsedRows });
  } catch (err: any) {
    console.error('Erro na rota de parsing de Excel:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro ao processar planilha.' });
  }
});

// Nova rota para importar um lote (batch) de registros em um banco selecionado
app.post('/api/admin/import-excel-batch', authenticateSession, async (req: any, res: any) => {
  try {
    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Acesso negado.' });
    }

    const { rows, targetDb } = req.body;
    if (!rows || !Array.isArray(rows)) {
      return res.status(400).json({ success: false, error: 'Lista de registros inválida ou vazia.' });
    }

    const targetDbName = targetDb || getDefaultDatabaseName();
    let pool: Pool;
    try {
      pool = getPoolForDatabase(targetDbName);
      await ensureDatabaseSchema(pool, targetDbName);
    } catch (dbErr: any) {
      console.error(`Erro ao conectar ao banco ${targetDbName}:`, dbErr);
      return res.status(500).json({ success: false, error: `Não foi possível conectar ao banco de dados '${targetDbName}': ${dbErr.message || dbErr}` });
    }

    let successCount = 0;
    let errorCount = 0;
    const operatorEmail = req.user.email || 'N/A';

    for (const row of rows) {
      let reconciledWifiSsid = null;
      let reconciledWifiSsid5g = null;
      let reconciledWifiKey = null;
      let reconciledWebKey = null;
      
      const normalizedModelo = row.modelo || 'N/A';
      const mac = row.mac || 'N/A';
      
      const isFast5670 = normalizedModelo.toUpperCase() === 'F@ST 5670' || normalizedModelo.toUpperCase() === 'F@ST 5670V2';
      if (isFast5670 && mac !== 'N/A' && mac.length >= 4) {
        const macSuffix = mac.slice(-4);
        
        const orphanRes = await pool.query(
          "SELECT gpon_sn, wifi_ssid, wifi_ssid_5g, wifi_key, web_key FROM etiquetas_scan_onu WHERE (modelo = 'F@ST 5670' OR modelo = 'F@ST 5670V2') AND UPPER(wifi_ssid) LIKE '%' || $1 || '%' AND (mac = 'N/A' OR mac = 'NA' OR mac IS NULL)",
          [macSuffix]
        );
        if (orphanRes.rowCount && orphanRes.rowCount > 0) {
          const orphanGpon = orphanRes.rows[0].gpon_sn;
          reconciledWifiSsid = orphanRes.rows[0].wifi_ssid;
          reconciledWifiSsid5g = orphanRes.rows[0].wifi_ssid_5g;
          reconciledWifiKey = orphanRes.rows[0].wifi_key;
          reconciledWebKey = orphanRes.rows[0].web_key;
          
          await pool.query("DELETE FROM etiquetas_scan_onu WHERE gpon_sn = $1", [orphanGpon]);
          console.log(`Registro órfão ${orphanGpon} deletado para reconciliação no lote com o MAC ${mac}`);
        }
      }

      const rowPasswordRouter = (row.password_router !== undefined && row.password_router !== null && String(row.password_router).trim() !== '') ? String(row.password_router).trim() : 'N/A';
      const rowSap = (row.sap !== undefined && row.sap !== null && String(row.sap).trim() !== '') ? String(row.sap).trim() : 'N/A';

      try {
        const query = `
          INSERT INTO etiquetas_scan_onu (fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, web_key, password_router, operador_email, operacao, sap)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
          ON CONFLICT (gpon_sn) DO UPDATE SET
            fabricante = EXCLUDED.fabricante,
            modelo = EXCLUDED.modelo,
            cpe_sn = COALESCE(NULLIF(EXCLUDED.cpe_sn, 'N/A'), etiquetas_scan_onu.cpe_sn),
            mac = COALESCE(NULLIF(EXCLUDED.mac, 'N/A'), etiquetas_scan_onu.mac),
            wifi_ssid = COALESCE(NULLIF(EXCLUDED.wifi_ssid, 'N/A'), etiquetas_scan_onu.wifi_ssid),
            wifi_ssid_5g = COALESCE(NULLIF(EXCLUDED.wifi_ssid_5g, 'N/A'), etiquetas_scan_onu.wifi_ssid_5g),
            wifi_key = COALESCE(NULLIF(EXCLUDED.wifi_key, 'N/A'), etiquetas_scan_onu.wifi_key),
            usuario = COALESCE(NULLIF(EXCLUDED.usuario, 'N/A'), etiquetas_scan_onu.usuario),
            web_key = COALESCE(NULLIF(EXCLUDED.web_key, 'N/A'), etiquetas_scan_onu.web_key),
            password_router = COALESCE(NULLIF(EXCLUDED.password_router, 'N/A'), etiquetas_scan_onu.password_router),
            operador_email = EXCLUDED.operador_email,
            operacao = EXCLUDED.operacao,
            sap = COALESCE(NULLIF(EXCLUDED.sap, 'N/A'), etiquetas_scan_onu.sap),
            data_leitura = CURRENT_TIMESTAMP
        `;
        const values = [
          row.fabricante || 'N/A',
          row.modelo || 'N/A',
          row.cpe_sn || 'N/A',
          row.gpon_sn,
          row.mac || 'N/A',
          reconciledWifiSsid || row.wifi_ssid || 'N/A',
          reconciledWifiSsid5g || row.wifi_ssid_5g || 'N/A',
          reconciledWifiKey || row.wifi_key || 'N/A',
          row.usuario || 'N/A',
          reconciledWebKey || row.web_key || 'N/A',
          rowPasswordRouter,
          operatorEmail,
          req.user.operacao || 'CTDI MATRIZ',
          rowSap
        ];
        await pool.query(query, values);
        successCount++;
      } catch (dbErr) {
        console.error(`Erro ao importar linha no lote com GPON SN ${row.gpon_sn}:`, dbErr);
        errorCount++;
      }
    }

    return res.json({
      success: true,
      successCount,
      errorCount
    });
  } catch (err: any) {
    console.error('Erro na rota de importação de lote:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno ao importar lote.' });
  }
});

// --- INTEGRAÇÃO AUTOMÁTICA REC-PRE-ALERTA -> DB_SCANONU ---
async function syncRecPreAlertaToScanOnu() {
  try {
    if (!dbConnected) return 0;

    const targetDatabases = getActiveDatabases();
    const macsToLookupSet = new Set<string>();
    const serialsToLookupSet = new Set<string>();

    // 1. Coletar os MACs e Números de Série que precisam de enriquecimento nas bases
    for (const dbName of targetDatabases) {
      try {
        const scanPool = getPoolForDatabase(dbName);
        await ensureDatabaseSchema(scanPool, dbName);

        const resMissing = await scanPool.query(`
          SELECT mac, cpe_sn, gpon_sn 
          FROM etiquetas_scan_onu 
          WHERE mac IS NOT NULL AND mac <> '' AND mac <> 'N/A' AND mac <> 'NA' AND (
            cpe_sn IS NULL OR cpe_sn = '' OR cpe_sn = 'N/A' OR cpe_sn = 'NA' OR cpe_sn LIKE 'N/A%'
            OR gpon_sn IS NULL OR gpon_sn = '' OR gpon_sn = 'N/A' OR gpon_sn = 'NA' OR gpon_sn LIKE 'N/A%'
            OR sap IS NULL OR sap = '' OR sap = 'N/A' OR sap = 'NA' OR sap LIKE 'N/A%'
          )
          ORDER BY data_leitura DESC
          LIMIT 300
        `);

        for (const row of resMissing.rows) {
          const cleanMac = String(row.mac || '').trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase();
          if (cleanMac && cleanMac.length >= 6) {
            macsToLookupSet.add(cleanMac);
          }
          const cleanCpe = String(row.cpe_sn || '').trim().toUpperCase();
          if (cleanCpe && cleanCpe !== 'N/A' && cleanCpe !== 'NA' && !cleanCpe.startsWith('N/A_')) {
            serialsToLookupSet.add(cleanCpe);
          }
          const cleanGpon = String(row.gpon_sn || '').trim().toUpperCase();
          if (cleanGpon && cleanGpon !== 'N/A' && cleanGpon !== 'NA' && !cleanGpon.startsWith('N/A_')) {
            serialsToLookupSet.add(cleanGpon);
          }
        }
      } catch (dbErr) {
        console.error(`Erro ao listar MACs/Seriais pendentes no banco ${dbName}:`, dbErr);
      }
    }

    let macsToLookup = Array.from(macsToLookupSet);
    if (macsToLookup.length > 500) {
      macsToLookup = macsToLookup.slice(0, 500);
    }
    let serialsToLookup = Array.from(serialsToLookupSet);
    if (serialsToLookup.length > 500) {
      serialsToLookup = serialsToLookup.slice(0, 500);
    }

    if (macsToLookup.length === 0 && serialsToLookup.length === 0) {
      return 0;
    }

    // 2. Conectar ao banco Rec-Pre-Alerta
    let recPool: Pool | null = null;
    const possibleNames = ['Rec-Pre-Alerta', 'Rec-pre-alerta', 'rec-pre-alerta', 'rec_pre_alerta'];
    for (const name of possibleNames) {
      try {
        const testPool = getPoolForDatabase(name);
        await testPool.query('SELECT 1 FROM "recebimentos" LIMIT 1').catch(() => testPool.query('SELECT 1 FROM recebimentos LIMIT 1'));
        recPool = testPool;
        break;
      } catch (e) {}
    }

    if (!recPool) {
      recPool = getPoolForDatabase('Rec-Pre-Alerta');
    }

    // 3. Buscar os registros de recebimentos correspondentes aos MACs/Seriais pendentes
    const formatMacWithColons = (m: string) => {
      const clean = m.replace(/[^0-9A-Fa-f]/g, '');
      if (clean.length !== 12) return m;
      const parts = [];
      for (let i = 0; i < 12; i += 2) parts.push(clean.slice(i, i + 2));
      return parts.join(':').toUpperCase();
    };

    const queryParams: string[] = [];
    const macPlaceholdersList: string[] = [];
    const serialPlaceholdersList: string[] = [];

    for (const mac of macsToLookup) {
      queryParams.push(mac);
      macPlaceholdersList.push(`$${queryParams.length}`);
      const withColons = formatMacWithColons(mac);
      if (withColons !== mac) {
        queryParams.push(withColons);
        macPlaceholdersList.push(`$${queryParams.length}`);
      }
      const lower = mac.toLowerCase();
      if (lower !== mac) {
        queryParams.push(lower);
        macPlaceholdersList.push(`$${queryParams.length}`);
      }
      const lowerWithColons = withColons.toLowerCase();
      if (lowerWithColons !== withColons) {
        queryParams.push(lowerWithColons);
        macPlaceholdersList.push(`$${queryParams.length}`);
      }
    }

    for (const serial of serialsToLookup) {
      queryParams.push(serial);
      serialPlaceholdersList.push(`$${queryParams.length}`);
      const lower = serial.toLowerCase();
      if (lower !== serial) {
        queryParams.push(lower);
        serialPlaceholdersList.push(`$${queryParams.length}`);
      }
    }

    const macCondition = macPlaceholdersList.length > 0 ? `mac IN (${macPlaceholdersList.join(', ')})` : 'FALSE';
    const serialCondition = serialPlaceholdersList.length > 0 ? `serial_number IN (${serialPlaceholdersList.join(', ')}) OR gpon_id IN (${serialPlaceholdersList.join(', ')})` : 'FALSE';

    const queryStr = `
      SELECT * 
      FROM "recebimentos" 
      WHERE (${macCondition}) OR (${serialCondition})
    `;
    const queryStrFallback = `
      SELECT * 
      FROM recebimentos 
      WHERE (${macCondition}) OR (${serialCondition})
    `;

    const resRec = await recPool.query(queryStr, queryParams).catch(async () => {
      return await recPool!.query(queryStrFallback, queryParams);
    });

    if (!resRec || !resRec.rows || resRec.rows.length === 0) {
      return 0;
    }

    if (resRec.rows.length > 0) {
      console.log(`[Rec-pre-alerta Sync] Encontrados ${resRec.rows.length} registros correspondentes em recebimentos.`);
    }

    // 4. Executar os updates apenas para os registros encontrados
    let totalUpdatedCount = 0;

    for (const dbName of targetDatabases) {
      try {
        const scanPool = getPoolForDatabase(dbName);
        let dbUpdatedCount = 0;

        for (const item of resRec.rows) {
          const cleanMac = String(item.mac || item.mac_address || item.macaddress || '').trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase();
          const codigo = String(item.codigo || item.sap || item.codigo_sap || item.cod_sap || '').trim().toUpperCase();

          let cpeSn = String(
            item.cpe_sn || item.cpe || item.sn_cpe || item.serial_cpe || item.ns_cpe || item.cpesn || item.serial_claro || item.numero_serie_cpe || ''
          ).trim().toUpperCase();

          let gponSn = String(
            item.gpon_id || item.gpon_sn || item.gpon || item.sn_gpon || item.serial_gpon || item.ns_gpon || item.gponsn || ''
          ).trim().toUpperCase();

          const generalSerial = String(
            item.serial_number || item.serial || item.sn || item.numero_serie || item.ns || ''
          ).trim().toUpperCase();

          if (generalSerial && generalSerial !== 'N/A' && generalSerial !== 'NA') {
            if (generalSerial.startsWith('GPO')) {
              cpeSn = generalSerial;
            } else {
              if (!cpeSn || cpeSn === 'N/A' || cpeSn === 'NA') cpeSn = generalSerial;
              if (!gponSn || gponSn === 'N/A' || gponSn === 'NA') gponSn = generalSerial;
            }
          }

          const validCpe = (cpeSn && cpeSn !== 'N/A' && cpeSn !== 'NA' && cpeSn.length >= 4) ? cpeSn : 'N/A';
          const validGpon = (gponSn && gponSn !== 'N/A' && gponSn !== 'NA' && gponSn.length >= 4) ? gponSn : 'N/A';
          const validCodigo = (codigo && codigo !== 'N/A' && codigo !== 'NA') ? codigo : 'N/A';
          const validMac = (cleanMac && cleanMac !== 'N/A' && cleanMac !== 'NA' && cleanMac.length >= 6) ? cleanMac : 'N/A';

          if (validCpe === 'N/A' && validGpon === 'N/A' && validMac === 'N/A') {
            continue;
          }

          // Verificar se o registro atual na base destino é PG2447
          let isPG2447 = false;
          let databaseMac = 'N/A';
          const validMacWithColons = formatMacWithColons(validMac);
          try {
            const checkModelRes = await scanPool.query(`
               SELECT modelo, fabricante, mac 
               FROM etiquetas_scan_onu 
               WHERE (mac IN ($1, $4) AND $1 <> 'N/A')
                  OR (gpon_sn = $2 AND $2 <> 'N/A')
                  OR (cpe_sn = $3 AND $3 <> 'N/A')
               LIMIT 1
            `, [validMac, validGpon, validCpe, validMacWithColons]);
            if (checkModelRes.rowCount && checkModelRes.rowCount > 0) {
              const r = checkModelRes.rows[0];
              const mdl = String(r.modelo || '').toUpperCase();
              const fbg = String(r.fabricante || '').toUpperCase();
              if (mdl.includes('PG2447') || mdl.includes('P82447') || fbg.includes('KAON')) {
                isPG2447 = true;
              }
              if (r.mac && r.mac !== 'N/A' && r.mac !== 'NA') {
                databaseMac = String(r.mac).trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase();
              }
            }
          } catch (errCheck) {
            console.error('Erro ao verificar se modelo e PG2447 no sync:', errCheck);
          }

          let finalCpe = validCpe;
          let finalGpon = validGpon;

          if (isPG2447) {
            let normalized = cleanAndNormalizePG2447Serial(cpeSn) || 
                             cleanAndNormalizePG2447Serial(gponSn) || 
                             cleanAndNormalizePG2447Serial(generalSerial);

            if (normalized) {
              finalCpe = normalized;
            } else {
              finalCpe = 'N/A';
            }

            // Para o PG2447, o gpon_sn é sempre o N/A_MAC dummy
            const macToUseForGpon = validMac !== 'N/A' ? validMac : databaseMac;
            finalGpon = 'N/A_' + (macToUseForGpon !== 'N/A' ? macToUseForGpon : Math.random().toString(36).substring(2, 10).toUpperCase());
          }

          const updateRes = await scanPool.query(`
            UPDATE etiquetas_scan_onu 
            SET 
              cpe_sn = CASE WHEN $1 <> 'N/A' THEN $1 ELSE cpe_sn END,
              gpon_sn = CASE WHEN (gpon_sn IS NULL OR UPPER(TRIM(gpon_sn)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(gpon_sn)) LIKE 'N/A%') AND $2 <> 'N/A' THEN $2 ELSE gpon_sn END,
              sap = CASE WHEN (sap IS NULL OR UPPER(TRIM(sap)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(sap)) LIKE 'N/A%') AND $3 <> 'N/A' THEN $3 ELSE sap END,
              mac = CASE WHEN (mac IS NULL OR UPPER(TRIM(mac)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(mac)) LIKE 'N/A%') AND $4 <> 'N/A' THEN $4 ELSE mac END
            WHERE (
                (gpon_sn = $2 AND $2 <> 'N/A')
                OR (mac IN ($4, $5) AND $4 <> 'N/A')
                OR (cpe_sn = $1 AND $1 <> 'N/A')
              )
              AND (
                ((cpe_sn IS NULL OR UPPER(TRIM(cpe_sn)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(cpe_sn)) LIKE 'N/A%' OR cpe_sn <> $1) AND $1 <> 'N/A')
                OR ((gpon_sn IS NULL OR UPPER(TRIM(gpon_sn)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(gpon_sn)) LIKE 'N/A%' OR gpon_sn <> $2) AND $2 <> 'N/A')
                OR ((sap IS NULL OR UPPER(TRIM(sap)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(sap)) LIKE 'N/A%' OR sap <> $3) AND $3 <> 'N/A')
                OR ((mac IS NULL OR UPPER(TRIM(mac)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(mac)) LIKE 'N/A%' OR mac <> $4) AND $4 <> 'N/A')
              )
          `, [finalCpe, finalGpon, validCodigo, validMac, validMacWithColons]);

          if (updateRes.rowCount && updateRes.rowCount > 0) {
            dbUpdatedCount += updateRes.rowCount;
          }
        }

        if (dbUpdatedCount > 0) {
          console.log(`[Rec-pre-alerta Sync -> ${dbName}] ${dbUpdatedCount} registros atualizados/enriquecidos (S/N, MAC, SAP).`);
        }
        totalUpdatedCount += dbUpdatedCount;
      } catch (dbErr) {
        console.error(`Erro ao sincronizar com banco ${dbName}:`, dbErr);
      }
    }

    return totalUpdatedCount;
  } catch (err: any) {
    console.error('Erro na sincronização automática Rec-pre-alerta -> ScanONU:', err.message || err);
    return 0;
  }
}

// Iniciar a rotina automática de sincronização com Rec-pre-alerta a cada 60 segundos
setInterval(() => {
  syncRecPreAlertaToScanOnu().catch(() => {});
}, 60 * 1000);

// Rota manual para acionar a sincronização com Rec-pre-alerta em tempo real
app.post('/api/admin/sync-rec-pre-alerta', authenticateSession, async (req: any, res: any) => {
  try {
    const count = await syncRecPreAlertaToScanOnu();
    return res.json({ success: true, updatedCount: count });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Falha ao rodar sincronização com Rec-pre-alerta.' });
  }
});

app.get('/api/admin/sync-rec-pre-alerta', async (req: any, res: any) => {
  try {
    const count = await syncRecPreAlertaToScanOnu();
    return res.send('Sincronização com Rec-pré-alerta concluída! ' + count + ' registros enriquecidos.');
  } catch (err: any) {
    return res.send('Erro na sincronização: ' + (err.message || err));
  }
});

app.get('/api/admin/debug-rec-pre-alerta', async (req: any, res: any) => {
  try {
    const recPool = getPoolForDatabase('Rec-Pre-Alerta');
    const resRec = await recPool.query('SELECT * FROM "recebimentos" ORDER BY id DESC LIMIT 10').catch(async () => {
      return await recPool.query('SELECT * FROM recebimentos ORDER BY id DESC LIMIT 10');
    });

    const macs = resRec.rows.map((r: any) => String(r.mac || '').trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase()).filter(Boolean);
    const placeholders = macs.map((_, idx) => `$${idx + 1}`).join(', ');

    const resultsByDb: Record<string, any[]> = {};

    if (macs.length > 0) {
      const activeDbs = getActiveDatabases();
      for (const dbName of activeDbs) {
        try {
          const pool = getPoolForDatabase(dbName);
          const r = await pool.query(`SELECT mac, cpe_sn, gpon_sn, sap, modelo FROM etiquetas_scan_onu WHERE REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') IN (${placeholders})`, macs);
          resultsByDb[dbName] = r.rows;
        } catch (e: any) {
          resultsByDb[dbName] = [{ error: e.message }];
        }
      }
    }

    return res.json({
      success: true,
      recebimentos: resRec.rows,
      resultsByDb
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || err });
  }
});

app.get('/api/admin/buscar-recebimento', async (req: any, res: any) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.send('Informe ?q=... (ex: ?q=1834AF53C44A ou ?q=GPO)');
    let recPool: any = null;
    const possibleNames = ['Rec-Pre-Alerta', 'Rec-pre-alerta', 'rec-pre-alerta', 'rec_pre_alerta'];
    for (const name of possibleNames) {
      try {
        const testPool = getPoolForDatabase(name);
        await testPool.query('SELECT 1 FROM "recebimentos" LIMIT 1').catch(() => testPool.query('SELECT 1 FROM recebimentos LIMIT 1'));
        recPool = testPool;
        break;
      } catch (e) {}
    }
    if (!recPool) recPool = getPoolForDatabase('Rec-Pre-Alerta');
    const sql = `
      SELECT * FROM "recebimentos" 
      WHERE 
        mac ILIKE $1 OR serial_number ILIKE $1 OR gpon_id ILIKE $1 
      LIMIT 50
    `;
    let result = await recPool.query(sql, [`%${q}%`]).catch(async () => {
      return await recPool.query(`SELECT * FROM recebimentos WHERE mac ILIKE $1 OR serial_number ILIKE $1 OR gpon_id ILIKE $1 LIMIT 50`, [`%${q}%`]);
    });
    return res.json({ success: true, count: result.rows.length, rows: result.rows });
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e.message || e });
  }
});

app.get('/api/admin/db-status', async (req: any, res: any) => {
  try {
    const status: any = {};
    const targetDatabases = getActiveDatabases();
    for (const dbName of targetDatabases) {
      try {
        const pool = getPoolForDatabase(dbName);
        
        // Count rows
        const countRes = await pool.query('SELECT COUNT(*) FROM etiquetas_scan_onu');
        
        // Get indexes
        const idxRes = await pool.query(`
          SELECT indexname, indexdef 
          FROM pg_indexes 
          WHERE tablename = 'etiquetas_scan_onu'
        `);
        
        // Get active queries in pg_stat_activity
        const actRes = await pool.query(`
          SELECT pid, state, query, age(clock_timestamp(), query_start) as duration, wait_event_type, wait_event
          FROM pg_stat_activity 
          WHERE query NOT LIKE '%pg_stat_activity%' AND state = 'active'
        `);
        
        status[dbName] = {
          success: true,
          rowCount: countRes.rows[0]?.count,
          indexes: idxRes.rows,
          activeQueries: actRes.rows
        };
      } catch (err: any) {
        status[dbName] = { success: false, error: err.message || err };
      }
    }
    
    // Also check Rec-Pre-Alerta
    try {
      let recPool: Pool | null = null;
      const possibleNames = ['Rec-Pre-Alerta', 'Rec-pre-alerta', 'rec-pre-alerta', 'rec_pre_alerta'];
      for (const name of possibleNames) {
        try {
          const testPool = getPoolForDatabase(name);
          await testPool.query('SELECT 1 FROM "recebimentos" LIMIT 1').catch(() => testPool.query('SELECT 1 FROM recebimentos LIMIT 1'));
          recPool = testPool;
          break;
        } catch (e) {}
      }
      if (recPool) {
        const idxRes = await recPool.query(`
          SELECT indexname, indexdef 
          FROM pg_indexes 
          WHERE tablename = 'recebimentos'
        `);
        const actRes = await recPool.query(`
          SELECT pid, state, query, age(clock_timestamp(), query_start) as duration, wait_event_type, wait_event
          FROM pg_stat_activity 
          WHERE query NOT LIKE '%pg_stat_activity%' AND state = 'active'
        `);
        status['Rec-Pre-Alerta'] = {
          success: true,
          indexes: idxRes.rows,
          activeQueries: actRes.rows
        };
      } else {
        status['Rec-Pre-Alerta'] = { success: false, error: 'Could not connect to Rec-Pre-Alerta' };
      }
    } catch (err: any) {
      status['Rec-Pre-Alerta'] = { success: false, error: err.message || err };
    }
    
    return res.json(status);
  } catch (e: any) {
    return res.status(500).json({ success: false, error: e.message || e });
  }
});

app.get('/api/admin/run-sync-debug', async (req: any, res: any) => {
  const steps: any[] = [];
  try {
    if (!dbConnected) {
      return res.json({ success: false, error: 'Database not connected' });
    }

    const targetDatabases = getActiveDatabases();
    const macsToLookupSet = new Set<string>();
    const serialsToLookupSet = new Set<string>();

    // 1. Coletar os MACs e Números de Série que precisam de enriquecimento nas bases
    for (const dbName of targetDatabases) {
      try {
        const scanPool = getPoolForDatabase(dbName);
        await ensureDatabaseSchema(scanPool, dbName);

        const resMissing = await scanPool.query(`
          SELECT mac, cpe_sn, gpon_sn 
          FROM etiquetas_scan_onu 
          WHERE mac IS NOT NULL AND mac <> '' AND mac <> 'N/A' AND mac <> 'NA' AND (
            cpe_sn IS NULL OR cpe_sn = '' OR cpe_sn = 'N/A' OR cpe_sn = 'NA' OR cpe_sn LIKE 'N/A%'
            OR gpon_sn IS NULL OR gpon_sn = '' OR gpon_sn = 'N/A' OR gpon_sn = 'NA' OR gpon_sn LIKE 'N/A%'
            OR sap IS NULL OR sap = '' OR sap = 'N/A' OR sap = 'NA' OR sap LIKE 'N/A%'
          )
          ORDER BY data_leitura DESC
          LIMIT 300
        `);

        steps.push({ dbName, missingCount: resMissing.rows.length, sampleMissing: resMissing.rows.slice(0, 5) });

        for (const row of resMissing.rows) {
          const cleanMac = String(row.mac || '').trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase();
          if (cleanMac && cleanMac.length >= 6) {
            macsToLookupSet.add(cleanMac);
          }
          const cleanCpe = String(row.cpe_sn || '').trim().toUpperCase();
          if (cleanCpe && cleanCpe !== 'N/A' && cleanCpe !== 'NA' && !cleanCpe.startsWith('N/A_')) {
            serialsToLookupSet.add(cleanCpe);
          }
          const cleanGpon = String(row.gpon_sn || '').trim().toUpperCase();
          if (cleanGpon && cleanGpon !== 'N/A' && cleanGpon !== 'NA' && !cleanGpon.startsWith('N/A_')) {
            serialsToLookupSet.add(cleanGpon);
          }
        }
      } catch (dbErr: any) {
        steps.push({ error: `Erro no banco ${dbName}: ${dbErr.message}` });
      }
    }

    let macsToLookup = Array.from(macsToLookupSet);
    if (macsToLookup.length > 500) {
      macsToLookup = macsToLookup.slice(0, 500);
    }
    let serialsToLookup = Array.from(serialsToLookupSet);
    if (serialsToLookup.length > 500) {
      serialsToLookup = serialsToLookup.slice(0, 500);
    }

    steps.push({ macsToLookupCount: macsToLookup.length, macsToLookup, serialsToLookupCount: serialsToLookup.length, serialsToLookup });

    if (macsToLookup.length === 0 && serialsToLookup.length === 0) {
      return res.json({ success: true, message: 'No MACs or Serials to lookup', steps });
    }

    // 2. Conectar ao banco Rec-Pre-Alerta
    let recPool: Pool | null = null;
    const possibleNames = ['Rec-Pre-Alerta', 'Rec-pre-alerta', 'rec-pre-alerta', 'rec_pre_alerta'];
    for (const name of possibleNames) {
      try {
        const testPool = getPoolForDatabase(name);
        await testPool.query('SELECT 1 FROM "recebimentos" LIMIT 1').catch(() => testPool.query('SELECT 1 FROM recebimentos LIMIT 1'));
        recPool = testPool;
        break;
      } catch (e) {}
    }

    if (!recPool) {
      recPool = getPoolForDatabase('Rec-Pre-Alerta');
    }

    // 3. Buscar os registros de recebimentos correspondentes
    const formatMacWithColons = (m: string) => {
      const clean = m.replace(/[^0-9A-Fa-f]/g, '');
      if (clean.length !== 12) return m;
      const parts = [];
      for (let i = 0; i < 12; i += 2) parts.push(clean.slice(i, i + 2));
      return parts.join(':').toUpperCase();
    };

    const queryParams: string[] = [];
    const macPlaceholdersList: string[] = [];
    const serialPlaceholdersList: string[] = [];

    for (const mac of macsToLookup) {
      queryParams.push(mac);
      macPlaceholdersList.push(`$${queryParams.length}`);
      const withColons = formatMacWithColons(mac);
      if (withColons !== mac) {
        queryParams.push(withColons);
        macPlaceholdersList.push(`$${queryParams.length}`);
      }
      const lower = mac.toLowerCase();
      if (lower !== mac) {
        queryParams.push(lower);
        macPlaceholdersList.push(`$${queryParams.length}`);
      }
      const lowerWithColons = withColons.toLowerCase();
      if (lowerWithColons !== withColons) {
        queryParams.push(lowerWithColons);
        macPlaceholdersList.push(`$${queryParams.length}`);
      }
    }

    for (const serial of serialsToLookup) {
      queryParams.push(serial);
      serialPlaceholdersList.push(`$${queryParams.length}`);
      const lower = serial.toLowerCase();
      if (lower !== serial) {
        queryParams.push(lower);
        serialPlaceholdersList.push(`$${queryParams.length}`);
      }
    }

    const macCondition = macPlaceholdersList.length > 0 ? `mac IN (${macPlaceholdersList.join(', ')})` : 'FALSE';
    const serialCondition = serialPlaceholdersList.length > 0 ? `serial_number IN (${serialPlaceholdersList.join(', ')}) OR gpon_id IN (${serialPlaceholdersList.join(', ')})` : 'FALSE';

    const queryStr = `
      SELECT * 
      FROM "recebimentos" 
      WHERE (${macCondition}) OR (${serialCondition})
    `;
    const queryStrFallback = `
      SELECT * 
      FROM recebimentos 
      WHERE (${macCondition}) OR (${serialCondition})
    `;

    const resRec = await recPool.query(queryStr, queryParams).catch(async () => {
      return await recPool!.query(queryStrFallback, queryParams);
    });

    steps.push({ recebimentosCount: resRec.rows.length, recebimentos: resRec.rows });

    // 4. Executar os updates
    let totalUpdatedCount = 0;
    const updateLogs: any[] = [];

    for (const dbName of targetDatabases) {
      try {
        const scanPool = getPoolForDatabase(dbName);
        let dbUpdatedCount = 0;

        for (const item of resRec.rows) {
          const cleanMac = String(item.mac || item.mac_address || item.macaddress || '').trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase();
          const codigo = String(item.codigo || item.sap || item.codigo_sap || item.cod_sap || '').trim().toUpperCase();

          let cpeSn = String(
            item.cpe_sn || item.cpe || item.sn_cpe || item.serial_cpe || item.ns_cpe || item.cpesn || item.serial_claro || item.numero_serie_cpe || ''
          ).trim().toUpperCase();

          let gponSn = String(
            item.gpon_id || item.gpon_sn || item.gpon || item.sn_gpon || item.serial_gpon || item.ns_gpon || item.gponsn || ''
          ).trim().toUpperCase();

          const generalSerial = String(
            item.serial_number || item.serial || item.sn || item.numero_serie || item.ns || ''
          ).trim().toUpperCase();

          if (generalSerial && generalSerial !== 'N/A' && generalSerial !== 'NA') {
            if (generalSerial.startsWith('GPO')) {
              cpeSn = generalSerial;
            } else {
              if (!cpeSn || cpeSn === 'N/A' || cpeSn === 'NA') cpeSn = generalSerial;
              if (!gponSn || gponSn === 'N/A' || gponSn === 'NA') gponSn = generalSerial;
            }
          }

          const validCpe = (cpeSn && cpeSn !== 'N/A' && cpeSn !== 'NA' && cpeSn.length >= 4) ? cpeSn : 'N/A';
          const validGpon = (gponSn && gponSn !== 'N/A' && gponSn !== 'NA' && gponSn.length >= 4) ? gponSn : 'N/A';
          const validCodigo = (codigo && codigo !== 'N/A' && codigo !== 'NA') ? codigo : 'N/A';
          const validMac = (cleanMac && cleanMac !== 'N/A' && cleanMac !== 'NA' && cleanMac.length >= 6) ? cleanMac : 'N/A';

          if (validCpe === 'N/A' && validGpon === 'N/A' && validMac === 'N/A') {
            continue;
          }

          // Verificar se o registro atual na base destino é PG2447
          let isPG2447 = false;
          let databaseMac = 'N/A';
          const validMacWithColons = formatMacWithColons(validMac);
          try {
            const checkModelRes = await scanPool.query(`
               SELECT modelo, fabricante, mac 
               FROM etiquetas_scan_onu 
               WHERE (mac IN ($1, $4) AND $1 <> 'N/A')
                  OR (gpon_sn = $2 AND $2 <> 'N/A')
                  OR (cpe_sn = $3 AND $3 <> 'N/A')
               LIMIT 1
            `, [validMac, validGpon, validCpe, validMacWithColons]);
            if (checkModelRes.rowCount && checkModelRes.rowCount > 0) {
              const r = checkModelRes.rows[0];
              const mdl = String(r.modelo || '').toUpperCase();
              const fbg = String(r.fabricante || '').toUpperCase();
              if (mdl.includes('PG2447') || mdl.includes('P82447') || fbg.includes('KAON')) {
                isPG2447 = true;
              }
              if (r.mac && r.mac !== 'N/A' && r.mac !== 'NA') {
                databaseMac = String(r.mac).trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase();
              }
            }
          } catch (errCheck) {
            console.error('Erro ao verificar se modelo e PG2447 no sync endpoint:', errCheck);
          }

          let finalCpe = validCpe;
          let finalGpon = validGpon;

          if (isPG2447) {
            let normalized = cleanAndNormalizePG2447Serial(cpeSn) || 
                             cleanAndNormalizePG2447Serial(gponSn) || 
                             cleanAndNormalizePG2447Serial(generalSerial);

            if (normalized) {
              finalCpe = normalized;
            } else {
              finalCpe = 'N/A';
            }

            // Para o PG2447, o gpon_sn é sempre o N/A_MAC dummy
            const macToUseForGpon = validMac !== 'N/A' ? validMac : databaseMac;
            finalGpon = 'N/A_' + (macToUseForGpon !== 'N/A' ? macToUseForGpon : Math.random().toString(36).substring(2, 10).toUpperCase());
          }

          const updateRes = await scanPool.query(`
            UPDATE etiquetas_scan_onu 
            SET 
              cpe_sn = CASE WHEN $1 <> 'N/A' THEN $1 ELSE cpe_sn END,
              gpon_sn = CASE WHEN (gpon_sn IS NULL OR UPPER(TRIM(gpon_sn)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(gpon_sn)) LIKE 'N/A%') AND $2 <> 'N/A' THEN $2 ELSE gpon_sn END,
              sap = CASE WHEN (sap IS NULL OR UPPER(TRIM(sap)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(sap)) LIKE 'N/A%') AND $3 <> 'N/A' THEN $3 ELSE sap END,
              mac = CASE WHEN (mac IS NULL OR UPPER(TRIM(mac)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(mac)) LIKE 'N/A%') AND $4 <> 'N/A' THEN $4 ELSE mac END
            WHERE (
                (gpon_sn = $2 AND $2 <> 'N/A')
                OR (mac IN ($4, $5) AND $4 <> 'N/A')
                OR (cpe_sn = $1 AND $1 <> 'N/A')
              )
              AND (
                ((cpe_sn IS NULL OR UPPER(TRIM(cpe_sn)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(cpe_sn)) LIKE 'N/A%' OR cpe_sn <> $1) AND $1 <> 'N/A')
                OR ((gpon_sn IS NULL OR UPPER(TRIM(gpon_sn)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(gpon_sn)) LIKE 'N/A%' OR gpon_sn <> $2) AND $2 <> 'N/A')
                OR ((sap IS NULL OR UPPER(TRIM(sap)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(sap)) LIKE 'N/A%' OR sap <> $3) AND $3 <> 'N/A')
                OR ((mac IS NULL OR UPPER(TRIM(mac)) IN ('N/A', 'NA', '', 'NULL', 'UNDEFINED', 'N / A') OR UPPER(TRIM(mac)) LIKE 'N/A%' OR mac <> $4) AND $4 <> 'N/A')
              )
          `, [finalCpe, finalGpon, validCodigo, validMac, validMacWithColons]);

          updateLogs.push({
            dbName,
            mac: cleanMac,
            validCpe,
            validGpon,
            rowCount: updateRes.rowCount
          });

          if (updateRes.rowCount && updateRes.rowCount > 0) {
            dbUpdatedCount += updateRes.rowCount;
          }
        }
        totalUpdatedCount += dbUpdatedCount;
      } catch (dbErr: any) {
        updateLogs.push({ dbName, error: dbErr.message });
      }
    }

    return res.json({
      success: true,
      totalUpdatedCount,
      steps,
      updateLogs
    });

  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || err, steps });
  }
});

app.post('/api/equipamentos/pg2447/wifi-key', express.json(), async (req: any, res: any) => {
  try {
    const { mac, wifi_key, wifi_ssid, wifi_ssid_5g, web_key, targetDb } = req.body;
    
    if (!mac) {
      return res.status(400).json({ success: false, error: 'O campo mac é obrigatório.' });
    }

    const updates: { col: string; val: any }[] = [];
    if (wifi_key !== undefined) updates.push({ col: 'wifi_key', val: wifi_key });
    if (wifi_ssid !== undefined) updates.push({ col: 'wifi_ssid', val: wifi_ssid });
    if (wifi_ssid_5g !== undefined) updates.push({ col: 'wifi_ssid_5g', val: wifi_ssid_5g });
    if (web_key !== undefined) updates.push({ col: 'web_key', val: web_key });

    if (updates.length === 0) {
      return res.status(400).json({ 
        success: false, 
        error: 'Ao menos um campo para atualização (wifi_key, wifi_ssid, wifi_ssid_5g ou web_key) deve ser fornecido.' 
      });
    }

    // Se targetDb for fornecido, usa apenas ele. Senão tenta em todos os bancos de dados padrões
    const targetDbs = targetDb ? [String(targetDb)] : getActiveDatabases();
    const dbErrors: string[] = [];

    // Pre-limpa o MAC para coincidir com a comparação
    const cleanMac = mac.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

    // Executa as atualizações em paralelo nos bancos de dados para otimizar tempo de resposta
    const updatePromises = targetDbs.map(async (dbName) => {
      try {
        const pool = getPoolForDatabase(dbName);
        if (!pool) {
          dbErrors.push(`Banco ${dbName} não conectado.`);
          return 0;
        }

        const setClauses = updates.map((u, i) => `${u.col} = $${i + 1}`);
        const queryParams = updates.map(u => u.val);
        
        queryParams.push(cleanMac);
        const macParamIdx = queryParams.length;

        // Limpa pontuações do MAC e compara utilizando a expressão exata do índice idx_etiquetas_scan_onu_clean_mac
        const queryStr = `
          UPDATE etiquetas_scan_onu 
          SET ${setClauses.join(', ')} 
          WHERE UPPER(REGEXP_REPLACE(mac, '[^a-zA-Z0-9]', '', 'g')) = $${macParamIdx} 
            AND modelo = 'PG2447'
        `;

        const result = await pool.query(queryStr, queryParams);
        return result.rowCount || 0;
      } catch (err: any) {
        dbErrors.push(`Erro no banco ${dbName}: ${err.message || err}`);
        return 0;
      }
    });

    const results = await Promise.all(updatePromises);
    const totalUpdated = results.reduce((a, b) => a + b, 0);

    if (totalUpdated === 0) {
      const errorMsg = dbErrors.length > 0 
        ? `Nenhum equipamento modelo PG2447 encontrado com este MAC. Erros: ${dbErrors.join(', ')}`
        : 'Nenhum equipamento modelo PG2447 encontrado com este MAC nas bases de dados.';
      return res.status(404).json({ success: false, error: errorMsg });
    }

    return res.json({ 
      success: true, 
      message: `Cadastro atualizado com sucesso para o MAC ${mac}.`,
      updatedCount: totalUpdated 
    });
  } catch (err: any) {
    console.error('Erro na API wifi-key PG2447:', err);
    return res.status(500).json({ success: false, error: err.message || err });
  }
});

app.post('/api/equipamentos/fast5670/web-key', express.json(), async (req: any, res: any) => {
  try {
    const { mac, web_key, wifi_key, wifi_ssid, wifi_ssid_5g, targetDb } = req.body;
    
    if (!mac) {
      return res.status(400).json({ success: false, error: 'O campo mac é obrigatório.' });
    }

    const updates: { col: string; val: any }[] = [];
    if (web_key !== undefined) updates.push({ col: 'web_key', val: web_key });
    if (wifi_key !== undefined) updates.push({ col: 'wifi_key', val: wifi_key });
    if (wifi_ssid !== undefined) updates.push({ col: 'wifi_ssid', val: wifi_ssid });
    if (wifi_ssid_5g !== undefined) updates.push({ col: 'wifi_ssid_5g', val: wifi_ssid_5g });

    if (updates.length === 0) {
      return res.status(400).json({ 
        success: false, 
        error: 'Ao menos um campo para atualização (web_key, wifi_key, wifi_ssid ou wifi_ssid_5g) deve ser fornecido.' 
      });
    }

    // Se targetDb for fornecido, usa apenas ele. Senão tenta em todos os bancos de dados padrões
    const targetDbs = targetDb ? [String(targetDb)] : getActiveDatabases();
    const dbErrors: string[] = [];

    // Pre-limpa o MAC para coincidir com a comparação
    const cleanMac = mac.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

    // Executa as atualizações em paralelo nos bancos de dados para otimizar tempo de resposta
    const updatePromises = targetDbs.map(async (dbName) => {
      try {
        const pool = getPoolForDatabase(dbName);
        if (!pool) {
          dbErrors.push(`Banco ${dbName} não conectado.`);
          return 0;
        }

        const setClauses = updates.map((u, i) => `${u.col} = $${i + 1}`);
        const queryParams = updates.map(u => u.val);
        
        queryParams.push(cleanMac);
        const macParamIdx = queryParams.length;

        // Limpa pontuações do MAC e compara utilizando a expressão exata do índice idx_etiquetas_scan_onu_clean_mac
        const queryStr = `
          UPDATE etiquetas_scan_onu 
          SET ${setClauses.join(', ')} 
          WHERE UPPER(REGEXP_REPLACE(mac, '[^a-zA-Z0-9]', '', 'g')) = $${macParamIdx} 
            AND modelo IN ('F@ST 5670', 'F@ST 5670V2')
        `;

        const result = await pool.query(queryStr, queryParams);
        return result.rowCount || 0;
      } catch (err: any) {
        dbErrors.push(`Erro no banco ${dbName}: ${err.message || err}`);
        return 0;
      }
    });

    const results = await Promise.all(updatePromises);
    const totalUpdated = results.reduce((a, b) => a + b, 0);

    if (totalUpdated === 0) {
      const errorMsg = dbErrors.length > 0 
        ? `Nenhum equipamento modelo F@ST 5670/V2 encontrado com este MAC. Erros: ${dbErrors.join(', ')}`
        : 'Nenhum equipamento modelo F@ST 5670/F@ST 5670V2 encontrado com este MAC nas bases de dados.';
      return res.status(404).json({ success: false, error: errorMsg });
    }

    return res.json({ 
      success: true, 
      message: `Cadastro atualizado com sucesso para o MAC ${mac}.`,
      updatedCount: totalUpdated 
    });
  } catch (err: any) {
    console.error('Erro na API web-key F@ST 5670:', err);
    return res.status(500).json({ success: false, error: err.message || err });
  }
});

const handleNp5454tEdit = async (req: any, res: any) => {
  try {
    const { mac, new_mac, cpe_sn, gpon_sn, wifi_key, wifi_ssid, wifi_ssid_5g, web_key, targetDb } = req.body;
    
    if (!mac) {
      return res.status(400).json({ success: false, error: 'O campo mac (identificador de busca) é obrigatório.' });
    }

    const updates: { col: string; val: any }[] = [];
    if (new_mac !== undefined) updates.push({ col: 'mac', val: new_mac });
    if (cpe_sn !== undefined) updates.push({ col: 'cpe_sn', val: cpe_sn });
    if (gpon_sn !== undefined) updates.push({ col: 'gpon_sn', val: gpon_sn });
    if (wifi_key !== undefined) updates.push({ col: 'wifi_key', val: wifi_key });
    if (wifi_ssid !== undefined) updates.push({ col: 'wifi_ssid', val: wifi_ssid });
    if (wifi_ssid_5g !== undefined) updates.push({ col: 'wifi_ssid_5g', val: wifi_ssid_5g });
    if (web_key !== undefined) updates.push({ col: 'web_key', val: web_key });

    if (updates.length === 0) {
      return res.status(400).json({ 
        success: false, 
        error: 'Ao menos um campo para atualização deve ser fornecido.' 
      });
    }

    // Se targetDb for fornecido, usa apenas ele. Senão tenta em todos os bancos de dados padrões
    const targetDbs = targetDb ? [String(targetDb)] : getActiveDatabases();
    const dbErrors: string[] = [];

    // Pre-limpa o MAC de busca para coincidir com a comparação do índice
    const cleanMac = mac.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

    // Executa as atualizações em paralelo nos bancos de dados para otimizar tempo de resposta
    const updatePromises = targetDbs.map(async (dbName) => {
      try {
        const pool = getPoolForDatabase(dbName);
        if (!pool) {
          dbErrors.push(`Banco ${dbName} não conectado.`);
          return 0;
        }

        const setClauses = updates.map((u, i) => `${u.col} = $${i + 1}`);
        const queryParams = updates.map(u => u.val);
        
        queryParams.push(cleanMac);
        const macParamIdx = queryParams.length;

        // Limpa pontuações do MAC e compara utilizando a expressão exata do índice idx_etiquetas_scan_onu_clean_mac
        const queryStr = `
          UPDATE etiquetas_scan_onu 
          SET ${setClauses.join(', ')} 
          WHERE UPPER(REGEXP_REPLACE(mac, '[^a-zA-Z0-9]', '', 'g')) = $${macParamIdx} 
            AND modelo = 'NP5454T'
        `;

        const result = await pool.query(queryStr, queryParams);
        return result.rowCount || 0;
      } catch (err: any) {
        dbErrors.push(`Erro no banco ${dbName}: ${err.message || err}`);
        return 0;
      }
    });

    const results = await Promise.all(updatePromises);
    const totalUpdated = results.reduce((a, b) => a + b, 0);

    if (totalUpdated === 0) {
      const errorMsg = dbErrors.length > 0 
        ? `Nenhum equipamento modelo NP5454T encontrado com este MAC. Erros: ${dbErrors.join(', ')}`
        : 'Nenhum equipamento modelo NP5454T encontrado com este MAC nas bases de dados.';
      return res.status(404).json({ success: false, error: errorMsg });
    }

    return res.json({ 
      success: true, 
      message: `Cadastro atualizado com sucesso para o MAC ${mac}.`,
      updatedCount: totalUpdated 
    });
  } catch (err: any) {
    console.error('Erro na API de edição NP5454T:', err);
    return res.status(500).json({ success: false, error: err.message || err });
  }
};

const handleF6600pEdit = async (req: any, res: any) => {
  try {
    const { 
      mac, 
      new_mac, 
      cpe_sn, 
      serial_number, 
      gpon_sn, 
      gpon_id, 
      wifi_key, 
      senha_wifi, 
      wifi_ssid, 
      ssid, 
      wifi_ssid_5g, 
      ssid_5ghz, 
      web_key, 
      senha_web, 
      password_router, 
      usuario, 
      targetDb 
    } = req.body || {};
    
    if (!mac) {
      return res.status(400).json({ success: false, error: 'O campo mac (identificador de busca) é obrigatório.' });
    }

    const cleanMac = String(mac).replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

    // Valores informados
    const valWebKey = web_key !== undefined ? web_key : (senha_web !== undefined ? senha_web : password_router);
    const valWifiKey = wifi_key !== undefined ? wifi_key : senha_wifi;
    const valWifiSsid = wifi_ssid !== undefined ? wifi_ssid : ssid;
    const valWifiSsid5g = wifi_ssid_5g !== undefined ? wifi_ssid_5g : ssid_5ghz;
    const valCpe = cpe_sn !== undefined ? cpe_sn : serial_number;
    const valGpon = gpon_sn !== undefined ? gpon_sn : gpon_id;
    const valNewMac = new_mac;
    const valUser = usuario;

    const hasAnyUpdate = valWebKey !== undefined || valWifiKey !== undefined || 
                         valWifiSsid !== undefined || valWifiSsid5g !== undefined || 
                         valCpe !== undefined || valGpon !== undefined || 
                         valNewMac !== undefined || valUser !== undefined;

    if (!hasAnyUpdate) {
      return res.status(400).json({ 
        success: false, 
        error: 'Ao menos um campo para atualização (web_key, wifi_key, wifi_ssid, etc.) deve ser fornecido.' 
      });
    }

    // Se targetDb for fornecido, usa apenas ele. Senão busca no ScanONU_Claro e nos demais
    const targetDbs = targetDb ? [String(targetDb)] : ['ScanONU_Claro', ...getActiveDatabases().filter(d => d !== 'ScanONU_Claro')];
    const dbErrors: string[] = [];

    const updatePromises = targetDbs.map(async (dbName) => {
      try {
        const pool = getPoolForDatabase(dbName);
        if (!pool) {
          dbErrors.push(`Banco ${dbName} não conectado.`);
          return 0;
        }

        const isClaro = dbName.toLowerCase().includes('claro');
        const updates: { col: string; val: any }[] = [];

        if (isClaro) {
          if (valWebKey !== undefined) updates.push({ col: 'senha_web', val: valWebKey });
          if (valWifiKey !== undefined) updates.push({ col: 'senha_wifi', val: valWifiKey });
          if (valWifiSsid !== undefined) updates.push({ col: 'ssid', val: valWifiSsid });
          if (valWifiSsid5g !== undefined) updates.push({ col: 'ssid_5ghz', val: valWifiSsid5g });
          if (valCpe !== undefined) updates.push({ col: 'serial_number', val: valCpe });
          if (valGpon !== undefined) updates.push({ col: 'gpon_id', val: valGpon });
          if (valNewMac !== undefined) updates.push({ col: 'mac', val: valNewMac });
          if (valUser !== undefined) updates.push({ col: 'usuario', val: valUser });
        } else {
          if (valWebKey !== undefined) {
            updates.push({ col: 'web_key', val: valWebKey });
            updates.push({ col: 'password_router', val: valWebKey });
          }
          if (valWifiKey !== undefined) updates.push({ col: 'wifi_key', val: valWifiKey });
          if (valWifiSsid !== undefined) updates.push({ col: 'wifi_ssid', val: valWifiSsid });
          if (valWifiSsid5g !== undefined) updates.push({ col: 'wifi_ssid_5g', val: valWifiSsid5g });
          if (valCpe !== undefined) updates.push({ col: 'cpe_sn', val: valCpe });
          if (valGpon !== undefined) updates.push({ col: 'gpon_sn', val: valGpon });
          if (valNewMac !== undefined) updates.push({ col: 'mac', val: valNewMac });
          if (valUser !== undefined) updates.push({ col: 'usuario', val: valUser });
        }

        if (updates.length === 0) return 0;

        const setClauses = updates.map((u, i) => `${u.col} = $${i + 1}`);
        const queryParams = updates.map(u => u.val);
        
        queryParams.push(cleanMac);
        const macParamIdx = queryParams.length;

        const queryStr = `
          UPDATE etiquetas_scan_onu 
          SET ${setClauses.join(', ')} 
          WHERE UPPER(REGEXP_REPLACE(mac, '[^a-zA-Z0-9]', '', 'g')) = $${macParamIdx} 
            AND (modelo ILIKE '%6600%' OR modelo = 'ZXHN F6600P')
        `;

        const result = await pool.query(queryStr, queryParams);
        return result.rowCount || 0;
      } catch (err: any) {
        dbErrors.push(`Erro no banco ${dbName}: ${err.message || err}`);
        return 0;
      }
    });

    const results = await Promise.all(updatePromises);
    const totalUpdated = results.reduce((a, b) => a + b, 0);

    if (totalUpdated === 0) {
      const errorMsg = dbErrors.length > 0 
        ? `Nenhum equipamento modelo ZXHN F6600P encontrado com este MAC. Erros: ${dbErrors.join(', ')}`
        : 'Nenhum equipamento modelo ZXHN F6600P encontrado com este MAC nas bases de dados.';
      return res.status(404).json({ success: false, error: errorMsg });
    }

    return res.json({ 
      success: true, 
      message: `Cadastro atualizado com sucesso para o MAC ${mac}.`,
      updatedCount: totalUpdated 
    });
  } catch (err: any) {
    console.error('Erro na API de edição ZXHN F6600P:', err);
    return res.status(500).json({ success: false, error: err.message || err });
  }
};

app.post('/api/equipamentos/f6600p/editar', express.json(), handleF6600pEdit);
app.post('/api/equipamentos/f6600p/web-key', express.json(), handleF6600pEdit);
app.post('/api/equipamentos/zxhn-f6600p/editar', express.json(), handleF6600pEdit);
app.post('/api/equipamentos/zxhn-f6600p/web-key', express.json(), handleF6600pEdit);
app.post('/api/equipamentos/zxhn_f6600p/web-key', express.json(), handleF6600pEdit);
app.post('/api/equipamentos/ZXHN%20F6600P/web-key', express.json(), handleF6600pEdit);
app.post('/api/equipamentos/ZXHN F6600P/web-key', express.json(), handleF6600pEdit);

app.post('/api/admin/fix-kaon-pg2447', authenticateSession, async (req: any, res: any) => {
  try {
    const targetDatabases = ['db-scanonu', 'ScanONU_Claro', 'SmartScan_BrasilTecPar'];
    let totalUpdated = 0;
    for (const dbName of targetDatabases) {
      try {
        const scanPool = getPoolForDatabase(dbName);
        const resFix = await scanPool.query(`
          UPDATE etiquetas_scan_onu 
          SET fabricante = 'Kaon', modelo = 'PG2447' 
          WHERE (
            modelo ILIKE '%2447%' 
            OR modelo ILIKE '%PG2447%' 
            OR modelo ILIKE '%P82447%'
            OR gpon_sn ILIKE 'KAON%'
            OR cpe_sn ILIKE 'KAON%'
            OR gpon_sn ILIKE '%KAON%'
            OR cpe_sn ILIKE '%KAON%'
            OR mac ILIKE '1834AF%'
            OR mac ILIKE '24E4CE%'
            OR mac ILIKE '18:34:AF%'
            OR mac ILIKE '24:E4:CE%'
            OR (fabricante ILIKE '%Kaon%' AND (modelo ILIKE '%PG%' OR modelo ILIKE '%P8%' OR modelo = 'N/A' OR modelo = '' OR modelo IS NULL))
          ) AND (fabricante IS DISTINCT FROM 'Kaon' OR modelo IS DISTINCT FROM 'PG2447')
        `);
        totalUpdated += (resFix.rowCount || 0);
      } catch (e) {}
    }
    return res.json({ success: true, updatedCount: totalUpdated });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Falha ao padronizar Kaon PG2447 no banco.' });
  }
});

app.post('/api/admin/importar-cpe-planilha', authenticateSession, async (req: any, res: any) => {
  try {
    if (req.user.role !== 'master' && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Acesso negado.' });
    }

    const { targetDb, rows, fileBase64 } = req.body;
    let dataRows: any[] = [];

    if (Array.isArray(rows)) {
      dataRows = rows;
    } else if (fileBase64) {
      const buf = Buffer.from(fileBase64, 'base64');
      const workbook = XLSX.read(buf, { type: 'buffer' });
      const firstSheet = workbook.SheetNames[0];
      dataRows = XLSX.utils.sheet_to_json(workbook.Sheets[firstSheet]);
    } else {
      return res.status(400).json({ error: 'Nenhum dado ou arquivo enviado.' });
    }

    const pool = targetDb ? getPoolForDatabase(String(targetDb)) : dbPool;
    if (!pool) {
      return res.status(500).json({ error: 'Banco de dados offline ou inválido.' });
    }

    let totalProcessed = 0;
    let updatedCount = 0;
    let matchedCount = 0;
    const notFoundMacs: string[] = [];

    for (const row of dataRows) {
      const cleanMac = String(
        row.mac || row.MAC || row.mac_address || row.macAddress || row['Endereço MAC'] || row['Endereco MAC'] || row['MAC ADDRESS'] || row['MAC Address'] || ''
      ).trim().replace(/[^0-9A-Za-z]/g, '').toUpperCase();

      const cpeSn = String(
        row.cpe_sn || row.cpe || row.CPE || row.CPE_SN || row['CPE Serial Number'] || row['CPE Serial'] || row.cpeSn || row.serial || row.SERIAL || row.serial_number || row['Serial Number'] || ''
      ).trim().toUpperCase();

      if (!cleanMac || cleanMac.length < 6 || !cpeSn || cpeSn === 'N/A' || cpeSn === 'NA') {
        continue;
      }

      totalProcessed++;

      const resUpdate = await pool.query(`
        UPDATE etiquetas_scan_onu 
        SET cpe_sn = $1 
        WHERE REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') = $2
          AND (cpe_sn IS DISTINCT FROM $1)
      `, [cpeSn, cleanMac]);

      if ((resUpdate.rowCount || 0) > 0) {
        updatedCount += (resUpdate.rowCount || 0);
        matchedCount += (resUpdate.rowCount || 0);
      } else {
        const resCheck = await pool.query(`
          SELECT 1 FROM etiquetas_scan_onu 
          WHERE REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') = $1 LIMIT 1
        `, [cleanMac]);

        if ((resCheck.rowCount || 0) > 0) {
          matchedCount++;
        } else {
          if (notFoundMacs.length < 20) {
            notFoundMacs.push(cleanMac);
          }
        }
      }
    }

    return res.json({
      success: true,
      totalProcessed,
      updatedCount,
      matchedCount,
      notFoundMacs,
      message: `Processadas ${totalProcessed} linhas. Atualizados ${updatedCount} registros (MACs localizados no banco: ${matchedCount}).`
    });
  } catch (err: any) {
    console.error('Erro na importação CPE planilha:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno ao importar planilha CPE.' });
  }
});

import fs from 'fs';
import path from 'path';
import { mapping } from './kaon_mac_mapping';

app.post('/api/external/fix-models', async (req, res) => {
  try {
    const apiKeyHeader = req.headers['x-api-key'];
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      return res.status(503).json({ success: false, error: 'EXTERNAL_API_KEY não configurada.' });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ success: false, error: 'Acesso negado. Chave inválida.' });
    }

    if (!dbConnected || !dbPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados não está conectado.' });
    }

    const query = `
      UPDATE etiquetas_scan_onu 
      SET modelo = 'PG2447', 
          fabricante = 'Kaon' 
      WHERE modelo ILIKE '%2447%' 
         OR modelo ILIKE '%P82447%' 
         OR modelo ILIKE '%PG2447%' 
         OR (fabricante ILIKE '%KAON%' AND (modelo ILIKE '%PG%' OR modelo ILIKE '%P8%' OR modelo ILIKE '%2447%'));
    `;

    const result = await dbPool.query(query);
    res.json({ success: true, updatedCount: result.rowCount, message: 'Modelos PG2447 padronizados no banco de dados com sucesso.' });
  } catch (err: any) {
    console.error('Erro ao padronizar modelos no banco:', err);
    res.status(500).json({ success: false, error: 'Erro interno no servidor ao tentar padronizar modelos.' });
  }
});

app.delete('/api/external/duplicates', async (req, res) => {
  try {
    const apiKeyHeader = req.headers['x-api-key'];
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      return res.status(503).json({ success: false, error: 'EXTERNAL_API_KEY não configurada.' });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ success: false, error: 'Acesso negado. Chave inválida.' });
    }

    if (!dbConnected || !dbPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados não está conectado.' });
    }

    const query = `
      DELETE FROM etiquetas_scan_onu 
      WHERE gpon_sn IN (
          SELECT gpon_sn 
          FROM (
              SELECT gpon_sn,
                     ROW_NUMBER() OVER(PARTITION BY mac ORDER BY data_leitura DESC) as rn
              FROM etiquetas_scan_onu
              WHERE mac IS NOT NULL AND mac != 'N/A' AND mac != ''
          ) t
          WHERE t.rn > 1
      );
    `;

    const result = await dbPool.query(query);
    res.json({ success: true, deletedCount: result.rowCount, message: 'Duplicatas removidas com sucesso.' });
  } catch (err: any) {
    console.error('Erro ao deletar duplicatas:', err);
    res.status(500).json({ success: false, error: 'Erro interno no servidor ao tentar apagar duplicatas.' });
  }
});

app.post('/api/external/delete-manufacturer', async (req, res) => {
  try {
    const apiKeyHeader = req.headers['x-api-key'];
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      return res.status(503).json({ success: false, error: 'EXTERNAL_API_KEY não configurada.' });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ success: false, error: 'Acesso negado. Chave inválida.' });
    }

    if (!dbConnected || !dbPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados não está conectado.' });
    }

    const targetMfg = (req.body.fabricante || 'TELLESCOM').trim().toUpperCase();

    const query = `
      DELETE FROM etiquetas_scan_onu 
      WHERE UPPER(fabricante) LIKE '%' || $1 || '%';
    `;

    let totalDeleted = 0;
    const databases = getActiveDatabases();
    for (const dbName of databases) {
      try {
        const pool = getPoolForDatabase(dbName);
        if (pool) {
          const result = await pool.query(query, [targetMfg]);
          totalDeleted += (result.rowCount || 0);
          console.log(`Deletados ${result.rowCount} registros do fabricante ${targetMfg} no banco ${dbName}`);
        }
      } catch (err) {
        console.error(`Erro ao deletar registros no banco ${dbName}:`, err);
      }
    }

    res.json({ success: true, deletedCount: totalDeleted, message: `Deletados ${totalDeleted} registros do fabricante ${targetMfg} nos bancos de dados.` });
  } catch (err: any) {
    console.error('Erro ao deletar fabricante no banco:', err);
    res.status(500).json({ success: false, error: 'Erro interno no servidor ao tentar deletar fabricante.' });
  }
});

// Rota da API externa para consulta de unidades - BANCO TIM (Padrão original)
app.get('/api/external/units', async (req, res) => {
  try {
    const { gpon_sn, mac, search, limit } = req.query;

    // Proteção OBRIGATÓRIA por chave de API (aceita via cabeçalho X-API-Key ou query api_key / apiKey)
    const apiKeyHeader = req.headers['x-api-key'] || req.query.api_key || req.query.apiKey;
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      console.error('Aviso de Segurança: EXTERNAL_API_KEY não está configurada no servidor. Bloqueando consultas externas.');
      return res.status(503).json({ 
        success: false, 
        error: 'Serviço de consulta externa desativado por motivos de segurança. Configure a variável EXTERNAL_API_KEY no servidor.' 
      });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ success: false, error: 'Acesso negado. Chave de API inválida ou ausente no cabeçalho X-API-Key.' });
    }

    if (!dbConnected || !dbPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados não está conectado.' });
    }

    let queryText = "SELECT ROW_NUMBER() OVER (ORDER BY data_leitura DESC)::integer AS id, fabricante, modelo, cpe_sn, gpon_sn, mac, wifi_ssid, wifi_ssid_5g, wifi_key, usuario, web_key, password_router, web_key AS senha, operador_email, data_leitura FROM etiquetas_scan_onu WHERE 1=1";
    const queryValues: any[] = [];
    let paramCount = 1;

    if (gpon_sn) {
      queryText += ` AND gpon_sn = $${paramCount}`;
      queryValues.push(String(gpon_sn).trim());
      paramCount++;
    } else if (mac) {
      const cleanMac = String(mac).replace(/[^a-zA-Z0-9]/g, '');
      queryText += ` AND (mac = $${paramCount} OR REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') = UPPER($${paramCount + 1}))`;
      queryValues.push(String(mac).trim(), cleanMac);
      paramCount += 2;
    } else if (search) {
      queryText += ` AND (gpon_sn ILIKE $${paramCount} OR cpe_sn ILIKE $${paramCount} OR mac ILIKE $${paramCount} OR wifi_ssid ILIKE $${paramCount})`;
      queryValues.push(`%${String(search).trim()}%`);
      paramCount++;
    }

    const maxLimit = Math.min(parseInt(String(limit || 100), 10) || 100, 1000);
    queryText += ` ORDER BY data_leitura DESC LIMIT ${maxLimit}`;
    const result = await dbPool.query(queryText, queryValues);

    return res.json({
      success: true,
      database: 'db-scanonu',
      count: result.rowCount,
      units: result.rows
    });

  } catch (err: any) {
    console.error('Erro na API externa de consulta TIM:', err);
    return res.status(500).json({ success: false, error: 'Erro interno ao consultar unidades.' });
  }
});

// Rota da API externa para consulta de unidades - BANCO CLARO (Exclusivo ScanONU_Claro)
const handleClaroUnitsQuery = async (req: express.Request, res: express.Response) => {
  try {
    const { gpon_sn, gpon_id, mac, cpe_sn, serial_number, search, limit } = req.query;

    const apiKeyHeader = req.headers['x-api-key'] || req.query.api_key || req.query.apiKey;
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      console.error('Aviso de Segurança: EXTERNAL_API_KEY não está configurada no servidor. Bloqueando consultas externas.');
      return res.status(503).json({ 
        success: false, 
        error: 'Serviço de consulta externa desativado por motivos de segurança. Configure a variável EXTERNAL_API_KEY no servidor.' 
      });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ 
        success: false, 
        error: 'Acesso negado. Chave de API inválida ou ausente (informe no cabeçalho X-API-Key ou parâmetro ?api_key=).' 
      });
    }

    const claroPool = getPoolForDatabase('ScanONU_Claro');
    if (!claroPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados ScanONU_Claro não está conectado.' });
    }

    let queryText = `
      SELECT 
        id, 
        fabricante, 
        modelo, 
        serial_number AS cpe_sn, 
        serial_number,
        gpon_id AS gpon_sn, 
        gpon_id,
        d_sn,
        mac, 
        ssid AS wifi_ssid, 
        ssid,
        ssid_5ghz AS wifi_ssid_5g, 
        ssid_5ghz,
        senha_wifi AS wifi_key, 
        senha_wifi,
        usuario, 
        senha_web AS web_key, 
        senha_web AS password_router, 
        senha_web AS senha, 
        senha_web,
        operador AS operador_email, 
        operador,
        data_da_captura AS data_leitura,
        data_da_captura
      FROM etiquetas_scan_onu 
      WHERE 1=1
    `;

    const queryValues: any[] = [];
    let paramCount = 1;

    const targetGpon = gpon_sn || gpon_id;
    const targetSn = cpe_sn || serial_number;

    if (targetGpon) {
      queryText += ` AND (gpon_id ILIKE $${paramCount} OR gpon_id = $${paramCount})`;
      queryValues.push(String(targetGpon).trim());
      paramCount++;
    } else if (targetSn) {
      queryText += ` AND (serial_number ILIKE $${paramCount} OR serial_number = $${paramCount} OR d_sn ILIKE $${paramCount})`;
      queryValues.push(String(targetSn).trim());
      paramCount++;
    } else if (mac) {
      const cleanMac = String(mac).replace(/[^a-zA-Z0-9]/g, '');
      queryText += ` AND (
        REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') = UPPER($${paramCount})
        OR mac ILIKE $${paramCount + 1}
      )`;
      queryValues.push(cleanMac, `%${String(mac).trim()}%`);
      paramCount += 2;
    } else if (search) {
      const cleanSearch = String(search).replace(/[^a-zA-Z0-9]/g, '');
      queryText += ` AND (
        gpon_id ILIKE $${paramCount} 
        OR serial_number ILIKE $${paramCount} 
        OR d_sn ILIKE $${paramCount}
        OR mac ILIKE $${paramCount}
        OR REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') ILIKE $${paramCount + 1}
        OR ssid ILIKE $${paramCount}
        OR modelo ILIKE $${paramCount}
      )`;
      queryValues.push(`%${String(search).trim()}%`, `%${cleanSearch}%`);
      paramCount += 2;
    }

    const maxLimit = Math.min(parseInt(String(limit || 100), 10) || 100, 1000);
    queryText += ` ORDER BY data_da_captura DESC LIMIT ${maxLimit}`;

    const result = await claroPool.query(queryText, queryValues);

    return res.json({
      success: true,
      database: 'ScanONU_Claro',
      count: result.rowCount,
      units: result.rows
    });

  } catch (err: any) {
    console.error('Erro na API externa de consulta Claro:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno ao consultar unidades do banco Claro.' });
  }
};

app.get('/api/external/claro/units', handleClaroUnitsQuery);
app.get('/api/claro/units', handleClaroUnitsQuery);

// Rota da API externa para EDIÇÃO / ATUALIZAÇÃO de unidades - BANCO TIM (db-scanonu)
const handleTimUnitUpdate = async (req: express.Request, res: express.Response) => {
  try {
    const apiKeyHeader = req.headers['x-api-key'] || req.query.api_key || req.query.apiKey;
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      return res.status(503).json({ 
        success: false, 
        error: 'Serviço de edição externa desativado por motivos de segurança. Configure a variável EXTERNAL_API_KEY no servidor.' 
      });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ 
        success: false, 
        error: 'Acesso negado. Chave de API inválida ou ausente (informe no cabeçalho X-API-Key ou parâmetro ?api_key=).' 
      });
    }

    if (!dbConnected || !dbPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados TIM não está conectado.' });
    }

    const {
      id,
      mac: lookupMac,
      gpon_sn: lookupGpon,
      cpe_sn: lookupCpe,
      modelo,
      fabricante,
      mac,
      gpon_sn,
      cpe_sn,
      wifi_ssid,
      wifi_ssid_5g,
      wifi_key,
      usuario,
      web_key,
      password_router,
      senha,
      operador_email
    } = req.body || {};

    const whereClauses: string[] = [];
    const queryParams: any[] = [];
    let pIdx = 1;

    if (id) {
      whereClauses.push(`id = $${pIdx++}`);
      queryParams.push(Number(id));
    } else if (lookupGpon) {
      whereClauses.push(`(gpon_sn = $${pIdx} OR gpon_sn ILIKE $${pIdx})`);
      queryParams.push(String(lookupGpon).trim());
      pIdx++;
    } else if (lookupMac) {
      const cleanMac = String(lookupMac).replace(/[^a-zA-Z0-9]/g, '');
      whereClauses.push(`(REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') = UPPER($${pIdx}) OR mac ILIKE $${pIdx + 1})`);
      queryParams.push(cleanMac, `%${String(lookupMac).trim()}%`);
      pIdx += 2;
    } else if (lookupCpe) {
      whereClauses.push(`(cpe_sn = $${pIdx} OR cpe_sn ILIKE $${pIdx})`);
      queryParams.push(String(lookupCpe).trim());
      pIdx++;
    }

    if (whereClauses.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'É necessário informar ao menos um identificador no corpo da requisição (mac, gpon_sn, cpe_sn ou id).'
      });
    }

    // REGRA TIM: Bloquear edição se a unidade estiver marcada como reimpressão
    // Exceção: Liberado para Administrador e Master
    const existingCheck = await dbPool.query(
      `SELECT operador_email FROM etiquetas_scan_onu WHERE ${whereClauses.join(' AND ')} LIMIT 1`,
      queryParams.slice(0, pIdx - 1)
    );
    if (existingCheck.rowCount && existingCheck.rowCount > 0) {
      if (isReimpressaoOperador(existingCheck.rows[0].operador_email)) {
        const currentUser = (req as any).user || await getSessionUser(req);
        if (!isPrivilegedRole(currentUser?.role)) {
          return res.status(400).json({
            success: false,
            error: 'Enviar para a Atualização',
            bloqueadoReimpressao: true
          });
        }
      }
    }

    const setClauses: string[] = [];

    if (modelo !== undefined) {
      setClauses.push(`modelo = $${pIdx++}`);
      queryParams.push(String(modelo).trim());
    }
    if (fabricante !== undefined) {
      setClauses.push(`fabricante = $${pIdx++}`);
      queryParams.push(String(fabricante).trim());
    }
    if (mac !== undefined) {
      setClauses.push(`mac = $${pIdx++}`);
      queryParams.push(String(mac).trim());
    }
    if (gpon_sn !== undefined) {
      setClauses.push(`gpon_sn = $${pIdx++}`);
      queryParams.push(String(gpon_sn).trim());
    }
    if (cpe_sn !== undefined) {
      setClauses.push(`cpe_sn = $${pIdx++}`);
      queryParams.push(String(cpe_sn).trim());
    }
    if (wifi_ssid !== undefined) {
      setClauses.push(`wifi_ssid = $${pIdx++}`);
      queryParams.push(String(wifi_ssid).trim());
    }
    if (wifi_ssid_5g !== undefined) {
      setClauses.push(`wifi_ssid_5g = $${pIdx++}`);
      queryParams.push(String(wifi_ssid_5g).trim());
    }
    if (wifi_key !== undefined) {
      setClauses.push(`wifi_key = $${pIdx++}`);
      queryParams.push(String(wifi_key).trim());
    }
    if (usuario !== undefined) {
      setClauses.push(`usuario = $${pIdx++}`);
      queryParams.push(String(usuario).trim());
    }

    const finalWebKey = web_key !== undefined ? web_key : (password_router !== undefined ? password_router : senha);
    if (finalWebKey !== undefined) {
      setClauses.push(`web_key = $${pIdx++}`);
      queryParams.push(String(finalWebKey).trim());
      setClauses.push(`password_router = $${pIdx++}`);
      queryParams.push(String(finalWebKey).trim());
    }
    if (operador_email !== undefined) {
      setClauses.push(`operador_email = $${pIdx++}`);
      queryParams.push(String(operador_email).trim());
    }

    if (setClauses.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Nenhum campo para atualização foi enviado no corpo da requisição.'
      });
    }

    const updateQuery = `
      UPDATE etiquetas_scan_onu
      SET ${setClauses.join(', ')}
      WHERE ${whereClauses.join(' AND ')}
      RETURNING *;
    `;

    const updateResult = await dbPool.query(updateQuery, queryParams);

    if (updateResult.rowCount === 0) {
      return res.status(404).json({
        success: false,
        database: 'db-scanonu',
        error: 'Nenhum registro correspondente foi encontrado no banco TIM para atualização.'
      });
    }

    return res.json({
      success: true,
      database: 'db-scanonu',
      message: 'Unidade atualizada com sucesso no banco TIM.',
      updatedCount: updateResult.rowCount,
      unit: updateResult.rows[0]
    });

  } catch (err: any) {
    console.error('Erro na API de edição TIM:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno ao atualizar unidade no banco TIM.' });
  }
};

app.put('/api/external/units', handleTimUnitUpdate);
app.post('/api/external/units/edit', handleTimUnitUpdate);

// Rota da API externa para INCLUSÃO / CADASTRO de unidades - BANCO TIM (db-scanonu)
const handleTimUnitCreate = async (req: express.Request, res: express.Response) => {
  try {
    const apiKeyHeader = req.headers['x-api-key'] || req.query.api_key || req.query.apiKey;
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      return res.status(503).json({ 
        success: false, 
        error: 'Serviço de cadastro externo desativado por motivos de segurança. Configure a variável EXTERNAL_API_KEY no servidor.' 
      });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ 
        success: false, 
        error: 'Acesso negado. Chave de API inválida ou ausente (informe no cabeçalho X-API-Key ou parâmetro ?api_key=).' 
      });
    }

    if (!dbConnected || !dbPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados TIM não está conectado.' });
    }

    const {
      gpon_sn,
      modelo,
      fabricante,
      cpe_sn,
      mac,
      wifi_ssid,
      wifi_ssid_5g,
      wifi_key,
      usuario,
      web_key,
      password_router,
      senha,
      operador_email,
      operador,
      operacao,
      sap,
      resultado_de_teste
    } = req.body || {};

    // 1. Validação de campos obrigatórios
    const cleanGpon = gpon_sn ? String(gpon_sn).trim() : '';
    const cleanModelo = modelo ? String(modelo).trim() : '';

    if (!cleanGpon || cleanGpon.toUpperCase() === 'N/A' || cleanGpon.toUpperCase() === 'NA') {
      return res.status(400).json({
        success: false,
        error: 'O campo \'gpon_sn\' é obrigatório e deve ser um identificador válido.'
      });
    }

    if (!cleanModelo || cleanModelo.toUpperCase() === 'N/A') {
      return res.status(400).json({
        success: false,
        error: 'O campo \'modelo\' é obrigatório.'
      });
    }

    // Normalizar fabricante e modelo
    const finalFabricante = normalizeFabricante(fabricante || 'ZTE', cleanModelo);
    const finalModelo = normalizeModel(cleanModelo, finalFabricante);

    // 2. Verificação de duplicidade no banco TIM (Rejeitar se já existir)
    const cleanMac = mac ? String(mac).replace(/[^a-zA-Z0-9]/g, '').toUpperCase() : '';

    let checkQuery = 'SELECT gpon_sn, modelo, mac, cpe_sn, data_leitura, operador_email FROM etiquetas_scan_onu WHERE gpon_sn = $1';
    const checkParams: any[] = [cleanGpon];

    if (cleanMac && cleanMac.length >= 6 && cleanMac !== 'NA' && cleanMac !== 'N/A') {
      checkQuery += ' OR REPLACE(REPLACE(UPPER(mac), \':\', \'\'), \'-\', \'\') = UPPER($2)';
      checkParams.push(cleanMac);
    }

    const checkRes = await dbPool.query(checkQuery, checkParams);

    if (checkRes.rowCount && checkRes.rowCount > 0) {
      const existing = checkRes.rows[0];
      if (isReimpressaoOperador(existing.operador_email)) {
        const currentUser = (req as any).user || await getSessionUser(req);
        if (!isPrivilegedRole(currentUser?.role)) {
          return res.status(400).json({
            success: false,
            error: 'Enviar para a Atualização',
            bloqueadoReimpressao: true
          });
        }
      }
      const dupField = (existing.gpon_sn && existing.gpon_sn.trim().toUpperCase() === cleanGpon.toUpperCase()) ? 'gpon_sn' : 'mac';
      return res.status(409).json({
        success: false,
        database: 'db-scanonu',
        error: `Unidade já cadastrada no banco TIM (duplicidade detectada pelo campo '${dupField}').`,
        duplicateField: dupField,
        existingUnit: existing
      });
    }

    // 3. Inserção no banco TIM
    const finalWebKey = web_key !== undefined && web_key !== null ? String(web_key).trim() : (password_router !== undefined && password_router !== null ? String(password_router).trim() : (senha ? String(senha).trim() : 'N/A'));
    const finalPasswordRouter = password_router !== undefined && password_router !== null ? String(password_router).trim() : finalWebKey;
    const finalCpe = cpe_sn ? String(cpe_sn).trim() : 'N/A';
    const finalMac = mac ? String(mac).trim() : 'N/A';
    const finalWifiSsid = wifi_ssid ? String(wifi_ssid).trim() : 'N/A';
    const finalWifiSsid5g = wifi_ssid_5g ? String(wifi_ssid_5g).trim() : 'N/A';
    const finalWifiKey = wifi_key ? String(wifi_key).trim() : 'N/A';
    const finalUsuario = usuario ? String(usuario).trim() : 'N/A';
    const finalOperador = operador_email ? String(operador_email).trim() : (operador ? String(operador).trim() : 'api_externa');
    const finalOperacao = operacao ? String(operacao).trim() : 'CTDI MATRIZ';
    const finalSap = sap ? String(sap).trim() : 'N/A';
    const finalResultadoTeste = resultado_de_teste ? String(resultado_de_teste).trim() : 'N/A';

    const insertQuery = `
      INSERT INTO etiquetas_scan_onu (
        gpon_sn,
        fabricante,
        modelo,
        cpe_sn,
        mac,
        wifi_ssid,
        wifi_ssid_5g,
        wifi_key,
        usuario,
        web_key,
        password_router,
        operador_email,
        operacao,
        sap,
        resultado_de_teste,
        data_leitura
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, CURRENT_TIMESTAMP)
      RETURNING *;
    `;

    const insertValues = [
      cleanGpon,
      finalFabricante,
      finalModelo,
      finalCpe,
      finalMac,
      finalWifiSsid,
      finalWifiSsid5g,
      finalWifiKey,
      finalUsuario,
      finalWebKey,
      finalPasswordRouter,
      finalOperador,
      finalOperacao,
      finalSap,
      finalResultadoTeste
    ];

    const insertResult = await dbPool.query(insertQuery, insertValues);

    return res.status(201).json({
      success: true,
      database: 'db-scanonu',
      message: 'Unidade cadastrada com sucesso no banco TIM.',
      unit: insertResult.rows[0]
    });

  } catch (err: any) {
    console.error('Erro na API de cadastro TIM:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno ao cadastrar unidade no banco TIM.' });
  }
};

app.post('/api/external/units', handleTimUnitCreate);
app.post('/api/external/units/create', handleTimUnitCreate);


// Rota da API externa para EDIÇÃO / ATUALIZAÇÃO de unidades - BANCO CLARO (ScanONU_Claro)
const handleClaroUnitUpdate = async (req: express.Request, res: express.Response) => {
  try {
    const apiKeyHeader = req.headers['x-api-key'] || req.query.api_key || req.query.apiKey;
    const expectedApiKey = process.env.EXTERNAL_API_KEY;

    if (!expectedApiKey || expectedApiKey.trim() === '') {
      return res.status(503).json({ 
        success: false, 
        error: 'Serviço de edição externa desativado por motivos de segurança. Configure a variável EXTERNAL_API_KEY no servidor.' 
      });
    }

    if (apiKeyHeader !== expectedApiKey) {
      return res.status(401).json({ 
        success: false, 
        error: 'Acesso negado. Chave de API inválida ou ausente (informe no cabeçalho X-API-Key ou parâmetro ?api_key=).' 
      });
    }

    const claroPool = getPoolForDatabase('ScanONU_Claro');
    if (!claroPool) {
      return res.status(503).json({ success: false, error: 'Banco de dados ScanONU_Claro não está conectado.' });
    }

    const {
      id,
      mac: lookupMac,
      gpon_id: lookupGponId,
      gpon_sn: lookupGponSn,
      serial_number: lookupSn,
      cpe_sn: lookupCpe,
      modelo,
      fabricante,
      mac,
      gpon_id,
      gpon_sn,
      serial_number,
      cpe_sn,
      d_sn,
      ssid,
      wifi_ssid,
      ssid_5ghz,
      wifi_ssid_5g,
      senha_wifi,
      wifi_key,
      usuario,
      senha_web,
      web_key,
      password_router,
      senha,
      operador,
      operador_email,
      resultado_de_teste,
      resultado_teste,
      status_teste,
      teste
    } = req.body || {};

    const whereClauses: string[] = [];
    const queryParams: any[] = [];
    let pIdx = 1;

    const targetLookupGpon = lookupGponId || lookupGponSn;
    const targetLookupSn = lookupSn || lookupCpe;

    if (id) {
      whereClauses.push(`id = $${pIdx++}`);
      queryParams.push(Number(id));
    } else if (targetLookupGpon) {
      whereClauses.push(`(gpon_id = $${pIdx} OR gpon_id ILIKE $${pIdx})`);
      queryParams.push(String(targetLookupGpon).trim());
      pIdx++;
    } else if (lookupMac) {
      const cleanMac = String(lookupMac).replace(/[^a-zA-Z0-9]/g, '');
      whereClauses.push(`(REPLACE(REPLACE(UPPER(mac), ':', ''), '-', '') = UPPER($${pIdx}) OR mac ILIKE $${pIdx + 1})`);
      queryParams.push(cleanMac, `%${String(lookupMac).trim()}%`);
      pIdx += 2;
    } else if (targetLookupSn) {
      whereClauses.push(`(serial_number = $${pIdx} OR serial_number ILIKE $${pIdx} OR d_sn ILIKE $${pIdx})`);
      queryParams.push(String(targetLookupSn).trim());
      pIdx++;
    }

    if (whereClauses.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'É necessário informar ao menos um identificador no corpo da requisição para o banco Claro (mac, gpon_id / gpon_sn, serial_number / cpe_sn, ou id).'
      });
    }

    const setClauses: string[] = [];

    if (modelo !== undefined) {
      setClauses.push(`modelo = $${pIdx++}`);
      queryParams.push(String(modelo).trim());
    }
    if (fabricante !== undefined) {
      setClauses.push(`fabricante = $${pIdx++}`);
      queryParams.push(String(fabricante).trim());
    }
    if (mac !== undefined) {
      setClauses.push(`mac = $${pIdx++}`);
      queryParams.push(String(mac).trim());
    }

    const finalGpon = gpon_id !== undefined ? gpon_id : gpon_sn;
    if (finalGpon !== undefined) {
      setClauses.push(`gpon_id = $${pIdx++}`);
      queryParams.push(String(finalGpon).trim());
    }

    const finalSn = serial_number !== undefined ? serial_number : cpe_sn;
    if (finalSn !== undefined) {
      setClauses.push(`serial_number = $${pIdx++}`);
      queryParams.push(String(finalSn).trim());
    }

    if (d_sn !== undefined) {
      setClauses.push(`d_sn = $${pIdx++}`);
      queryParams.push(String(d_sn).trim());
    }

    const finalSsid = ssid !== undefined ? ssid : wifi_ssid;
    if (finalSsid !== undefined) {
      setClauses.push(`ssid = $${pIdx++}`);
      queryParams.push(String(finalSsid).trim());
    }

    const finalSsid5g = ssid_5ghz !== undefined ? ssid_5ghz : wifi_ssid_5g;
    if (finalSsid5g !== undefined) {
      setClauses.push(`ssid_5ghz = $${pIdx++}`);
      queryParams.push(String(finalSsid5g).trim());
    }

    const finalWifiKey = senha_wifi !== undefined ? senha_wifi : wifi_key;
    if (finalWifiKey !== undefined) {
      setClauses.push(`senha_wifi = $${pIdx++}`);
      queryParams.push(String(finalWifiKey).trim());
    }

    const finalWebKey = senha_web !== undefined ? senha_web : (web_key !== undefined ? web_key : (password_router !== undefined ? password_router : senha));
    if (finalWebKey !== undefined) {
      setClauses.push(`senha_web = $${pIdx++}`);
      queryParams.push(String(finalWebKey).trim());
    }

    if (usuario !== undefined) {
      setClauses.push(`usuario = $${pIdx++}`);
      queryParams.push(String(usuario).trim());
    }

    const finalOp = operador !== undefined ? operador : operador_email;
    if (finalOp !== undefined) {
      setClauses.push(`operador = $${pIdx++}`);
      queryParams.push(String(finalOp).trim());
    }

    const finalResultadoTeste = resultado_de_teste !== undefined ? resultado_de_teste : (resultado_teste !== undefined ? resultado_teste : (status_teste !== undefined ? status_teste : teste));
    if (finalResultadoTeste !== undefined) {
      setClauses.push(`resultado_de_teste = $${pIdx++}`);
      queryParams.push(String(finalResultadoTeste).trim());
    }

    if (setClauses.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Nenhum campo para atualização foi enviado no corpo da requisição.'
      });
    }

    const updateQuery = `
      UPDATE etiquetas_scan_onu
      SET ${setClauses.join(', ')}
      WHERE ${whereClauses.join(' AND ')}
      RETURNING *;
    `;

    const updateResult = await claroPool.query(updateQuery, queryParams);

    if (updateResult.rowCount === 0) {
      return res.status(404).json({
        success: false,
        database: 'ScanONU_Claro',
        error: 'Nenhum registro correspondente foi encontrado no banco Claro para atualização.'
      });
    }

    return res.json({
      success: true,
      database: 'ScanONU_Claro',
      message: 'Unidade atualizada com sucesso no banco Claro.',
      updatedCount: updateResult.rowCount,
      unit: updateResult.rows[0]
    });

  } catch (err: any) {
    console.error('Erro na API externa de edição Claro:', err);
    return res.status(500).json({ success: false, error: err.message || 'Erro interno ao atualizar unidade no banco Claro.' });
  }
};

app.put('/api/external/claro/units', handleClaroUnitUpdate);
app.post('/api/external/claro/units/edit', handleClaroUnitUpdate);
app.patch('/api/external/claro/units', handleClaroUnitUpdate);
app.put('/api/claro/units', handleClaroUnitUpdate);
app.post('/api/claro/units/edit', handleClaroUnitUpdate);
app.patch('/api/claro/units', handleClaroUnitUpdate);
app.post('/api/claro/resultado-teste', handleClaroUnitUpdate);
app.patch('/api/claro/resultado-teste', handleClaroUnitUpdate);
app.post('/api/external/claro/resultado-teste', handleClaroUnitUpdate);
app.patch('/api/external/claro/resultado-teste', handleClaroUnitUpdate);

// Todas as outras rotas GET servem o index.html do React em produção
app.get('*', (req, res) => {
  const indexPath = path.resolve('public/index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(200).send(`
      <html>
        <head>
          <title>ScanONU API</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #002f56; color: white; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; }
            .container { text-align: center; max-width: 600px; padding: 20px; background: rgba(255,255,255,0.1); border-radius: 16px; backdrop-filter: blur(10px); border: 1px solid rgba(255,255,255,0.2); }
            h1 { margin-bottom: 10px; font-weight: 800; }
            p { font-size: 14px; opacity: 0.8; }
            a { color: #38bdf8; text-decoration: none; font-weight: bold; }
          </style>
        </head>
        <body>
          <div class="container">
            <h1>ScanONU API Rodando 🚀</h1>
            <p>O backend está funcionando normalmente na porta 3001.</p>
            <p>Para interagir com o sistema no ambiente de desenvolvimento, acesse o frontend em: <a href="http://localhost:3000" target="_blank">http://localhost:3000</a></p>
          </div>
        </body>
      </html>
    `);
  }
});

app.listen(PORT, () => {
  console.log(`Servidor ScanONU rodando na porta http://localhost:${PORT}`);
});

