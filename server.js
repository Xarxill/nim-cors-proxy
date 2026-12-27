const express = require('express');
const axios = require('axios');
const http = require('http');
const https = require('https');

const app = express();

// ---- CORS ----
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

const NVIDIA_BASE = 'https://integrate.api.nvidia.com';
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

// Keep-alive agents
const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });

// Global rate limiter (respects OpenRouter 20/min)
let lastRequestTime = 0;
const MIN_INTERVAL_MS = 3500; // 20/min = 3s, use 3.5s for safety

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function rateLimit() {
  const now = Date.now();
  const elapsed = now - lastRequestTime;
  if (elapsed < MIN_INTERVAL_MS) {
    await sleep(MIN_INTERVAL_MS - elapsed);
  }
  lastRequestTime = Date.now();
}

// ---- Provider detection ----
function detectProvider(req) {
  const auth = (req.headers.authorization || '').toLowerCase();
  if (auth.startsWith('bearer nvapi-') || auth.startsWith('nvapi-')) return 'nvidia';
  if (auth.startsWith('bearer sk-or-') || auth.startsWith('sk-or-')) return 'openrouter';
  const model = (req.body && req.body.model) || '';
  if (model.startsWith('moonshotai/')) return 'nvidia';
  return 'openrouter';
}

// ---- Body modifications per provider ----
function prepareBody(body, provider) {
  const out = JSON.parse(JSON.stringify(body));

  if (provider === 'nvidia') {
    // NVIDIA NIM (Kimi) — thinking OFF
    out.reasoning_effort = 'low';
    out.chat_template_kwargs = out.chat_template_kwargs || {};
    out.chat_template_kwargs.thinking = false;
    delete out.reasoning;
    delete out.provider;
    delete out.models;
    delete out.thinking;
    delete out.enable_thinking;
  } else {
    // OpenRouter (GLM 5.3) — lowest reasoning + fallback providers
    out.reasoning = { effort: 'low' };
    out.reasoning_effort = 'low';
    out.provider = {
      allow_fallbacks: true,
      sort: 'throughput'
    };
    delete out.chat_template_kwargs;
    delete out.thinking;
    delete out.enable_thinking;

    // Optional model fallback chain
    if (out.model && out.model.includes('glm-5.3:free')) {
      out.models = [out.model, 'z-ai/glm-5.3-flash:free'];
    }
  }

  return out;
}

// ---- Main handler ----
app.post(['/v1/chat/completions', '/api/v1/chat/completions'], async (req, res) => {
  let clientDisconnected = false;
  let heartbeatTimer = null;
  let responseStarted = false;

  const cleanup = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  req.on('close', () => {
    clientDisconnected = true;
    cleanup();
    console.log('⚠️ Client disconnected');
  });

  res.on('error', (err) => {
    console.error('Response error:', err.message);
    cleanup();
  });

  try {
    const provider = detectProvider(req);
    const body = prepareBody(req.body, provider);
    const isStream = !!body.stream;

    console.log(`[${new Date().toISOString()}] ${provider.toUpperCase()} | model=${body.model} | stream=${isStream}`);

    // For streaming: start SSE response immediately + heartbeats so
    // Render/Janitor don't time out during retries
    if (isStream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(': starting\n\n');
      responseStarted = true;

      heartbeatTimer = setInterval(() => {
        if (!res.writableEnded && !clientDisconnected) {
          res.write(': keep-alive\n\n');
        }
      }, 15000);
    }

    const url = provider === 'nvidia'
      ? `${NVIDIA_BASE}/v1/chat/completions`
      : `${OPENROUTER_BASE}/chat/completions`;

    const maxAttempts = 60; // plenty for several minutes of retries
    let lastError = 'unknown';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (clientDisconnected) {
        console.log('Client gone, stopping retries');
        return;
      }

      // Respect OpenRouter 20/min limit
      await rateLimit();

      try {
        console.log(`🎯 Attempt ${attempt}/${maxAttempts} → ${provider}`);

        const response = await axios.post(url, body, {
          headers: {
            'Authorization': req.headers.authorization,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://janitorai.com',
            'X-Title': 'JanitorAI Proxy'
          },
          responseType: isStream ? 'stream' : 'json',
          timeout: 90000,
          httpAgent,
          httpsAgent,
          validateStatus: () => true // handle errors ourselves
        });

        // ---- Success ----
        if (response.status >= 200 && response.status < 300) {
          console.log(`✅ Success on attempt ${attempt}`);

          if (isStream) {
            cleanup();

            const upstream = response.data;

            upstream.on('data', (chunk) => {
              if (!clientDisconnected && !res.writableEnded) {
                if (!res.write(chunk)) {
                  upstream.pause();
                  res.once('drain', () => {
                    if (!clientDisconnected) upstream.resume();
                  });
                }
              }
            });

            upstream.on('end', () => {
              if (!res.writableEnded) res.end();
            });

            upstream.on('error', (err) => {
              console.error('Upstream stream error:', err.message);
              if (!res.writableEnded) res.end();
            });
          } else {
            res.json(response.data);
          }
          return;
        }

        // ---- Error response ----
        console.log(`❌ Attempt ${attempt}: HTTP ${response.status}`);

        // Parse retry-after from headers
        let retryAfterMs = 0;
        const raHeader = response.headers['retry-after'];
        if (raHeader) {
          const ra = parseInt(raHeader, 10);
          if (!isNaN(ra)) retryAfterMs = ra * 1000;
        }

        // Parse error body
        let errorData = null;
        if (isStream) {
          let errBody = '';
          try {
            for await (const chunk of response.data) {
              errBody += chunk.toString();
              if (errBody.length > 8000) break;
            }
            try { errorData = JSON.parse(errBody); } catch {}
          } catch (readErr) {
            console.error('Error reading error stream:', readErr.message);
          } finally {
            try { response.data.destroy(); } catch {}
          }
        } else {
          errorData = response.data;
        }

        // Respect retry_after_seconds from OpenRouter/Decart metadata
        const metaRetry = errorData?.error?.metadata?.retry_after_seconds;
        if (metaRetry) {
          retryAfterMs = Math.max(retryAfterMs, metaRetry * 1000);
        }

        lastError = errorData?.error?.message || `HTTP ${response.status}`;

        // Retry on 429 and 5xx
        if (response.status === 429 || response.status >= 500) {
          const wait = Math.max(retryAfterMs, MIN_INTERVAL_MS);
          console.log(`⏳ Retrying in ${(wait / 1000).toFixed(1)}s (attempt ${attempt}/${maxAttempts})`);
          await sleep(wait);
          continue;
        }

        // Non-retryable (400, 401, 403, etc.)
        throw new Error(`Non-retryable HTTP ${response.status}: ${lastError}`);

      } catch (error) {
        // Network errors — retry
        if (
          error.code === 'ECONNABORTED' ||
          error.code === 'ETIMEDOUT' ||
          error.code === 'ECONNRESET' ||
          error.code === 'ECONNREFUSED' ||
          error.code === 'ENOTFOUND'
        ) {
          console.log(`❌ Attempt ${attempt}: network error ${error.code}`);
          lastError = error.code;
          await sleep(MIN_INTERVAL_MS);
          continue;
        }
        throw error;
      }
    }

    throw new Error(`All ${maxAttempts} attempts failed. Last error: ${lastError}`);

  } catch (error) {
    console.error('🔥 Proxy error:', error.message);
    cleanup();

    if (!responseStarted) {
      // Never sent headers — send proper HTTP error
      if (!res.headersSent) {
        res.status(504).json({
          error: {
            message: error.message || 'Proxy failed after retries',
            type: 'proxy_error',
            code: 504
          }
        });
      }
    } else {
      // Already streaming — send SSE error and close
      if (!res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify({
            error: { message: error.message || 'Proxy failed', type: 'proxy_error' }
          })}\n\n`);
          res.write('data: [DONE]\n\n');
        } catch {}
        res.end();
      }
    }
  }
});

// ---- Models list (optional, for compatibility) ----
app.get(['/v1/models', '/api/v1/models'], (req, res) => {
  res.json({
    object: 'list',
    data: [
      { id: 'moonshotai/kimi-k3.1-pro', object: 'model', owned_by: 'nvidia' },
      { id: 'z-ai/glm-5.3:free', object: 'model', owned_by: 'openrouter' }
    ]
  });
});

app.get('/', (req, res) => res.send('Proxy OK — multi-provider with retry'));

app.all('*', (req, res) => {
  res.status(404).json({
    error: { message: `Endpoint ${req.path} not found`, type: 'invalid_request_error' }
  });
});

const PORT = process.env.PORT || 10000;
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Multi-provider proxy on port ${PORT}`);
});
server.timeout = 0;
