const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');

const app = express();

// ---- CORS ----
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

const NVIDIA_TARGET = 'https://integrate.api.nvidia.com';
const OPENROUTER_TARGET = 'https://openrouter.ai';

// ---- Detect which provider to use ----
function detectProvider(req) {
  const auth = (req.headers.authorization || '').toLowerCase();

  // NVIDIA NIM keys start with "nvapi-"
  if (auth.startsWith('bearer nvapi-') || auth.startsWith('nvapi-')) {
    return 'nvidia';
  }

  // OpenRouter keys start with "sk-or-"
  if (auth.startsWith('bearer sk-or-') || auth.startsWith('sk-or-')) {
    return 'openrouter';
  }

  // Fallback: check model name prefix
  const model = (req.body && req.body.model) || '';
  if (model.startsWith('moonshotai/')) return 'nvidia';

  // Default to OpenRouter
  return 'openrouter';
}

// ---- Parse body first, then detect provider before proxy sees the request ----
app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  req._provider = detectProvider(req);
  next();
});

// ---- Proxy with dynamic target + path rewrite ----
const proxy = createProxyMiddleware({
  changeOrigin: true,

  // Dynamically pick target based on provider
  router: (req) => {
    const provider = req._provider || detectProvider(req);
    const target = provider === 'nvidia' ? NVIDIA_TARGET : OPENROUTER_TARGET;
    console.log(`🎯 Routing to ${provider} → ${target}`);
    return target;
  },

  // Rewrite path based on provider:
  // OpenRouter: /v1/... → /api/v1/...
  // NVIDIA:     /api/v1/... → /v1/...
  pathRewrite: (path, req) => {
    const provider = req._provider || detectProvider(req);

    if (provider === 'openrouter') {
      if (path.startsWith('/api/v1/')) return path;
      if (path.startsWith('/v1/')) return '/api' + path;
      return path;
    }

    // NVIDIA: normalize /api/v1/ to /v1/
    if (path.startsWith('/api/v1/')) return path.replace('/api/v1/', '/v1/');
    return path;
  },

  on: {
    proxyReq: (proxyReq, req, res) => {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);

      // Forward headers
      if (req.headers.authorization) {
        proxyReq.setHeader('Authorization', req.headers.authorization);
      }
      if (req.headers['content-type']) {
        proxyReq.setHeader('Content-Type', req.headers['content-type']);
      }

      // ---- Disconnect handling ----
      const onClientClose = () => {
        if (!res.writableEnded) {
          console.log('⚠️ Client disconnected, aborting upstream request');
          proxyReq.destroy();
        }
      };
      res.on('close', onClientClose);
      res.on('finish', () => res.off('close', onClientClose));

      // ---- Provider-specific body modifications ----
      if (req.body) {
        const provider = req._provider || detectProvider(req);
        console.log(`🧠 Provider: ${provider}`);

        if (provider === 'nvidia') {
          // ---- NVIDIA NIM (Kimi) – thinking disabled ----
          req.body.reasoning_effort = 'low';
          req.body.chat_template_kwargs = req.body.chat_template_kwargs || {};
          req.body.chat_template_kwargs.thinking = false;

          // Remove OpenRouter-specific fields
          delete req.body.reasoning;
          delete req.body.provider;
          delete req.body.models;
          delete req.body.thinking;
          delete req.body.enable_thinking;

          console.log('🧠 NVIDIA mode: thinking disabled, reasoning_effort=low');
        } else {
          // ---- OpenRouter (GLM 5.3) – lowest reasoning + model fallback ----
          req.body.reasoning = { effort: 'low' };
          req.body.reasoning_effort = 'low';

          req.body.provider = {
            allow_fallbacks: true,
            sort: 'throughput'
          };

          // Model fallback chain to survive single-provider 429s
          if (req.body.model && req.body.model.includes('glm')) {
            req.body.models = [
              req.body.model,
              'z-ai/glm-5.3-flash:free'
            ];
          }

          // Remove NVIDIA-specific fields
          delete req.body.chat_template_kwargs;
          delete req.body.thinking;
          delete req.body.enable_thinking;

          console.log('🧠 OpenRouter mode: reasoning=low, fallback active');
        }

        const bodyData = JSON.stringify(req.body);
        console.log(`Request body size: ${bodyData.length} bytes`);
        proxyReq.setHeader('Content-Length', Buffer.byteLength(bodyData));
        proxyReq.write(bodyData);
        proxyReq.end();
      }
    },

    proxyRes: (proxyRes, req, res) => {
      console.log(`← Response status: ${proxyRes.statusCode}`);

      proxyRes.headers['access-control-allow-origin'] = '*';
      proxyRes.headers['access-control-allow-headers'] = 'Authorization, Content-Type';

      if (proxyRes.statusCode >= 400) {
        let body = '';
        proxyRes.on('data', (chunk) => { body += chunk.toString(); });
        proxyRes.on('end', () => console.error('Upstream error body:', body));
      }
    },

    error: (err, req, res) => {
      console.error('Proxy error:', err.code || err.message);
      if (!res.headersSent) {
        const status = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' ? 504 : 502;
        res.writeHead(status, { 'Content-Type': 'text/plain' });
        res.end('Proxy error: ' + (err.code || err.message));
      }
    },
  },
});

app.get('/', (req, res) =>
  res.send('Proxy OK – multi-provider (NVIDIA NIM + OpenRouter)')
);
app.use('/', proxy);

const PORT = process.env.PORT || 10000;
const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`CORS proxy running on port ${PORT}`)
);
server.timeout = 0;
