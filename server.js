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

// OpenRouter target
const openrouterTarget = 'https://openrouter.ai';

const proxy = createProxyMiddleware({
  target: openrouterTarget,
  changeOrigin: true,

  // Accept both /v1/chat/completions and /api/v1/chat/completions
  pathRewrite: (path) => {
    if (path.startsWith('/api/v1/')) return path;
    if (path.startsWith('/v1/')) return '/api' + path;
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

      // ---- Force LOW reasoning effort + Provider Rotation ----
      if (req.body) {
        // 1. OpenRouter unified reasoning object
        req.body.reasoning = {
          effort: 'low'
        };

        // 2. Top-level reasoning_effort for APIs that read that field
        req.body.reasoning_effort = 'low';

        // 3. Remove any conflicting fields JanitorAI may send
        delete req.body.chat_template_kwargs;
        delete req.body.thinking;
        delete req.body.enable_thinking;

        // 4. Provider rotation / failover settings
        req.body.provider = {
          // Allow backup providers if the primary is unavailable or rate-limited
          allow_fallbacks: true,
          // Sort by throughput (fastest tokens/sec) to prioritize providers with capacity
          sort: 'throughput',
          // Optional: add specific provider slugs here to skip them permanently
          // Example: ignore: ['Decart']
          ignore: []
        };

        const bodyData = JSON.stringify(req.body);
        console.log(`Request body size: ${bodyData.length} bytes (reasoning=low, provider rotation active)`);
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
        proxyRes.on('end', () => console.error('OpenRouter error body:', body));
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

app.use(express.json({ limit: '50mb' }));
app.get('/', (req, res) => res.send('Proxy OK'));
app.use('/', proxy);

const PORT = process.env.PORT || 10000;
const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`CORS proxy running on port ${PORT}`)
);
server.timeout = 0;
