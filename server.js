const express = require('express');
const { createProxyMiddleware } = require('http-proxy-middleware');
const https = require('https');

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

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 4;

// ---- Detect which provider to use ----
function detectProvider(req) {
  const auth = (req.headers.authorization || '').toLowerCase();

  if (auth.startsWith('bearer nvapi-') || auth.startsWith('nvapi-')) {
    return 'nvidia';
  }
  if (auth.startsWith('bearer sk-or-') || auth.startsWith('sk-or-')) {
    return 'openrouter';
  }

  const model = (req.body && req.body.model) || '';
  if (model.startsWith('moonshotai/')) return 'nvidia';

  return 'openrouter';
}

// ---- Retry helper for transient 429/5xx upstream errors ----
function forwardWithRetry(req, res, attempt = 1) {
  if (req._aborted || res.writableEnded) {
    console.log('⏹️ Retry aborted (client gone)');
    return;
  }

  const urlObj = new URL(req._fullUrl);
  const bodyData = req._bodyData;

  const options = {
    hostname: urlObj.hostname,
    port: 443,
    path: urlObj.pathname + urlObj.search,
    method: 'POST',
    headers: {
      'Authorization': req.headers.authorization || '',
      'Content-Type': req.headers['content-type'] || 'application/json',
      'Content-Length': Buffer.byteLength(bodyData),
      'Accept-Encoding': 'identity'
    }
  };

  console.log(`🔁 Retry ${attempt}/${MAX_RETRIES} → ${req._fullUrl}`);

  const upstreamReq = https.request(options, (upstreamRes) => {
    console.log(`← Retry response status: ${upstreamRes.statusCode}`);

    if (RETRYABLE_STATUS.has(upstreamRes.statusCode) && attempt < MAX_RETRIES) {
      upstreamRes.resume(); // drain body
      const delay = Math.min(1500 * attempt, 6000);
      console.log(`⏳ Waiting ${delay}ms before retry ${attempt + 1}`);
      setTimeout(() => forwardWithRetry(req, res, attempt + 1), delay);
      return;
    }

    const headers = { ...upstreamRes.headers };
    headers['access-control-allow-origin'] = '*';
    headers['access-control-allow-headers'] = 'Authorization, Content-Type';
    res.writeHead(upstreamRes.statusCode, headers);

    if (upstreamRes.statusCode >= 400) {
      let errBody = '';
      upstreamRes.on('data', chunk => {
        if (errBody.length < 2000) errBody += chunk.toString();
      });
      upstreamRes.on('end', () => console.error('Final upstream error body:', errBody));
    }

    upstreamRes.pipe(res);
    upstreamRes.on('error', (err) => {
      console.error('Retry upstream stream error:', err.message);
      if (!res.writableEnded) res.end();
    });
  });

  upstreamReq.on('error', (err) => {
    console.error('Retry request error:', err.message);
    if (attempt < MAX_RETRIES) {
      const delay = Math.min(1500 * attempt, 6000);
      setTimeout(() => forwardWithRetry(req, res, attempt + 1), delay);
    } else if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Proxy retry error: ' + err.message);
    }
  });

  upstreamReq.write(bodyData);
  upstreamReq.end();
}

app.use(express.json({ limit: '50mb' }));

app.use((req, res, next) => {
  req._provider = detectProvider(req);
  req._aborted = false;
  next();
});

const proxy = createProxyMiddleware({
  target: NVIDIA_TARGET,
  changeOrigin: true,
  selfHandleResponse: true, // handle response ourselves for retry + streaming

  router: (req) => {
    const provider = req._provider || detectProvider(req);
    const target = provider === 'nvidia' ? NVIDIA_TARGET : OPENROUTER_TARGET;
    console.log(`🎯 Routing to ${provider} → ${target}`);
    return target;
  },

  pathRewrite: (path, req) => {
    const provider = req._provider || detectProvider(req);

    if (provider === 'openrouter') {
      if (path.startsWith('/api/v1/')) return path;
      if (path.startsWith('/v1/')) return '/api' + path;
      return path;
    }

    if (path.startsWith('/api/v1/')) return path.replace('/api/v1/', '/v1/');
    return path;
  },

  on: {
    proxyReq: (proxyReq, req, res) => {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);

      if (req.headers.authorization) {
        proxyReq.setHeader('Authorization', req.headers.authorization);
      }
      if (req.headers['content-type']) {
        proxyReq.setHeader('Content-Type', req.headers['content-type']);
      }

      // ---- Disconnect handling ----
      const onClientClose = () => {
        if (!res.writableEnded) {
          req._aborted = true;
          console.log('⚠️ Client disconnected, aborting upstream request');
          proxyReq.destroy();
        }
      };
      res.on('close', onClientClose);
      res.on('finish', () => res.off('close', onClientClose));
      req.on('close', () => { req._aborted = true; });

      // ---- Provider-specific body modifications ----
      if (req.body) {
        const provider = req._provider || detectProvider(req);
        console.log(`🧠 Provider: ${provider}`);

        if (provider === 'nvidia') {
          // NVIDIA NIM (Kimi) – thinking disabled
          req.body.reasoning_effort = 'low';
          req.body.chat_template_kwargs = req.body.chat_template_kwargs || {};
          req.body.chat_template_kwargs.thinking = false;

          delete req.body.reasoning;
          delete req.body.provider;
          delete req.body.models;
          delete req.body.thinking;
          delete req.body.enable_thinking;

          console.log('🧠 NVIDIA mode: thinking disabled, reasoning_effort=low');
        } else {
          // OpenRouter (GLM 5.3) – lowest reasoning + model fallback
          req.body.reasoning = { effort: 'low' };
          req.body.reasoning_effort = 'low';

          req.body.provider = {
            allow_fallbacks: true,
            sort: 'throughput'
          };

          if (req.body.model && req.body.model.includes('glm')) {
            req.body.models = [
              req.body.model,
              'z-ai/glm-5.3-flash:free'
            ];
          }

          delete req.body.chat_template_kwargs;
          delete req.body.thinking;
          delete req.body.enable_thinking;

          console.log('🧠 OpenRouter mode: reasoning=low, fallback active');
        }

        const bodyData = JSON.stringify(req.body);
        req._bodyData = bodyData;
        console.log(`Request body size: ${bodyData.length} bytes`);
        proxyReq.setHeader('Content-Length', Buffer.byteLength(bodyData));
        proxyReq.write(bodyData);
        proxyReq.end();

        // Compute full URL for retries
        let path = req.url;
        if (provider === 'openrouter') {
          if (!path.startsWith('/api/v1/')) {
            path = path.startsWith('/v1/') ? '/api' + path : '/api/v1/chat/completions';
          }
          req._fullUrl = `https://openrouter.ai${path}`;
        } else {
          if (path.startsWith('/api/v1/')) path = path.replace('/api/v1/', '/v1/');
          if (!path.startsWith('/v1/')) path = '/v1/chat/completions';
          req._fullUrl = `https://integrate.api.nvidia.com${path}`;
        }
      }
    },

    proxyRes: (proxyRes, req, res) => {
      console.log(`← Response status: ${proxyRes.statusCode}`);

      // If retryable error and we have saved body/url, discard and retry
      if (RETRYABLE_STATUS.has(proxyRes.statusCode) && req._fullUrl && req._bodyData && !res.headersSent) {
        console.log(`⚠️ Retryable status ${proxyRes.statusCode} – discarding initial response and retrying`);
        proxyRes.resume();
        setTimeout(() => forwardWithRetry(req, res, 1), 1000);
        return;
      }

      // Normal response (success or non-retryable error)
      const headers = { ...proxyRes.headers };
      headers['access-control-allow-origin'] = '*';
      headers['access-control-allow-headers'] = 'Authorization, Content-Type';
      res.writeHead(proxyRes.statusCode, headers);

      if (proxyRes.statusCode >= 400) {
        let errBody = '';
        proxyRes.on('data', chunk => {
          if (errBody.length < 2000) errBody += chunk.toString();
        });
        proxyRes.on('end', () => console.error('Upstream error body:', errBody));
      }

      proxyRes.pipe(res);
      proxyRes.on('error', (err) => {
        console.error('Stream error:', err.message);
        if (!res.writableEnded) res.end();
      });
    },

    error: (err, req, res) => {
      console.error('Proxy error:', err.code || err.message);
      if (!res.headersSent) {
        const status = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' ? 504 : 502;
        res.writeHead(status, { 'Content-Type': 'text/plain' });
        res.end('Proxy error: ' + (err.code || err.message));
      }
    }
  }
});

app.get('/', (req, res) =>
  res.send('Proxy OK – multi-provider (NVIDIA NIM + OpenRouter) with retries')
);
app.use('/', proxy);

const PORT = process.env.PORT || 10000;
const server = app.listen(PORT, '0.0.0.0', () =>
  console.log(`CORS proxy running on port ${PORT}`)
);
server.timeout = 0;
