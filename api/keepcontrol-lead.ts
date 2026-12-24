type ApiRequest = {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
};

type ApiResponse = {
  status: (statusCode: number) => ApiResponse;
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};

type LeadInput = {
  name?: unknown;
  email?: unknown;
  phone?: unknown;
  address?: unknown;
  message?: unknown;
  turnstileToken?: unknown;
  visitorId?: unknown;
  sessionId?: unknown;
};

const asText = (value: unknown, maxLength: number) =>
  typeof value === 'string' ? value.trim().slice(0, maxLength) : '';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_IPS = 10_000;

// Contagem em memória: vale por instância da função e zera quando ela reinicia.
const attemptsByIp = new Map<string, { count: number; resetAt: number }>();

// Na Vercel, estes cabeçalhos são definidos pela plataforma, não pelo cliente.
const getClientIp = (headers: ApiRequest['headers']) => {
  const header = headers['x-real-ip'] ?? headers['x-forwarded-for'];
  const value = Array.isArray(header) ? header[0] : header;
  return value?.split(',')[0].trim() || 'unknown';
};

/** Registra a tentativa e retorna os segundos de espera, ou 0 se estiver liberada. */
const checkRateLimit = (ip: string) => {
  const now = Date.now();
  const current = attemptsByIp.get(ip);

  if (current && current.resetAt > now) {
    current.count += 1;
    return current.count > RATE_LIMIT_MAX ? Math.ceil((current.resetAt - now) / 1000) : 0;
  }

  if (attemptsByIp.size >= RATE_LIMIT_MAX_IPS) {
    for (const [key, entry] of attemptsByIp) {
      if (entry.resetAt <= now) attemptsByIp.delete(key);
    }
    if (attemptsByIp.size >= RATE_LIMIT_MAX_IPS) {
      attemptsByIp.delete(attemptsByIp.keys().next().value!);
    }
  }

  attemptsByIp.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  return 0;
};

// Cada token só pode ser validado uma vez: não repetir esta chamada para o mesmo envio.
const verifyTurnstile = async (secret: string, token: string) => {
  const response = await fetch(SITEVERIFY_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret, response: token }),
    signal: AbortSignal.timeout(5000),
  });
  const result = (await response.json()) as { success?: boolean; 'error-codes'?: string[] };

  if (result.success !== true) {
    console.warn('Turnstile rejected the token', result['error-codes']);
    return false;
  }
  return true;
};

export default async function handler(req: ApiRequest, res: ApiResponse) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const retryAfter = checkRateLimit(getClientIp(req.headers));
  if (retryAfter > 0) {
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Too many requests' });
  }

  const baseUrl = process.env.KEEP_CONTROL_BASE_URL?.replace(/\/+$/, '');
  const apiKey = process.env.KEEP_CONTROL_API_KEY;
  const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;

  if (!baseUrl || !apiKey) {
    console.error('KeepControl is not configured');
    return res.status(503).json({ error: 'Lead integration unavailable' });
  }

  if (!turnstileSecret) {
    console.error('Turnstile is not configured');
    return res.status(503).json({ error: 'Lead integration unavailable' });
  }

  const input = (req.body ?? {}) as LeadInput;
  const name = asText(input.name, 120);
  const email = asText(input.email, 255);
  const phone = asText(input.phone, 40);
  const address = asText(input.address, 500);
  const originalMessage = asText(input.message, 2000);

  if (!name || (!email && !phone)) {
    return res.status(400).json({ error: 'Invalid lead data' });
  }

  const turnstileToken = typeof input.turnstileToken === 'string' ? input.turnstileToken.trim() : '';
  if (!turnstileToken || turnstileToken.length > 2048) {
    return res.status(403).json({ error: 'Verification failed' });
  }

  try {
    if (!(await verifyTurnstile(turnstileSecret, turnstileToken))) {
      return res.status(403).json({ error: 'Verification failed' });
    }
  } catch (error) {
    console.error('Turnstile request failed', error);
    return res.status(502).json({ error: 'Verification unavailable' });
  }

  const lead = {
    name,
    ...(email && { email }),
    ...(phone && { phone }),
    ...(address && { address }),
    ...(originalMessage && { message: originalMessage }),
    ...(asText(input.visitorId, 255) && { visitorId: asText(input.visitorId, 255) }),
    ...(asText(input.sessionId, 255) && { sessionId: asText(input.sessionId, 255) }),
  };

  try {
    const keepControlResponse = await fetch(`${baseUrl}/api/v1/leads`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify(lead),
      signal: AbortSignal.timeout(8000),
    });

    if (!keepControlResponse.ok) {
      const details = await keepControlResponse.text();
      console.error('KeepControl lead error', keepControlResponse.status, details);
      return res.status(502).json({ error: 'Lead provider rejected the request' });
    }

    return res.status(201).json({ created: true });
  } catch (error) {
    console.error('KeepControl request failed', error);
    return res.status(502).json({ error: 'Lead provider unavailable' });
  }
}
