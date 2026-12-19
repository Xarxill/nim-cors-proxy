const express = require('express');
const { createProxyMiddleware, fixRequestBody } = require('http-proxy-middleware');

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

const nimTarget = 'https://integrate.api.nvidia.com';

const proxy = createProxyMiddleware({
  target: nimTarget,
  changeOrigin: true,
  proxyTimeout: 90000,
  timeout: 90000,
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

      // ---- Force NO thinking (clean NIM-compatible way) ----
      if (req.body) {
        // Remove reasoning_effort to avoid conflict with thinking:false
        delete req.body.reasoning_effort;

        // Disable thinking via NIM's chat template switch
        req.body.chat_template_kwargs = req.body.chat_template_kwargs || {};
        req.body.chat_template_kwargs.thinking = false;

        // Remove any leftover conflicting fields Janitor may send
        delete req.body.thinking;
        delete req.body.enable_thinking;

        // Correctly serialize modified body (also handles Content-Length)
        proxyReq.removeHeader('transfer-encoding');
        fixRequestBody(proxyReq, req);

        console.log('🧠 Thinking disabled (no reasoning mode)');
      }
    },
    proxyRes: (proxyRes, req, res) => {
      console.log(`← Response status: ${proxyRes.statusCode}`);

      proxyRes.headers['access-control-allow-origin'] = '*';
      proxyRes.headers['access-control-allow-headers'] = 'Authorization, Content-Type';

      if (proxyRes.statusCode >= 400) {
        let body = '';
        proxyRes.on('data', (chunk) => { body += chunk.toString(); });
        proxyRes.on('end', () => console.error('NVIDIA error body:', body));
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
