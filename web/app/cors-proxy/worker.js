/**
 * Worker do TuiTV Web no Cloudflare: entrega o site (arquivos estáticos) e, em /proxy/, busca por ele o que o
 * navegador bloqueia — endereços http:// numa página https:// e servidores sem cabeçalhos de CORS.
 *
 *   GET /proxy/?url=<endereço codificado>          lista, guia, API, capa ou vídeo
 *   GET /proxy/?url=<endereço codificado>&hls=1    playlist HLS: os endereços internos também passam por aqui
 *
 * Só atende o próprio site (e as origens de ALLOWED_ORIGINS, separadas por vírgula).
 * Os endereços contêm usuário e senha: nunca registre a URL em logs (observability desligada no wrangler.jsonc).
 */
const MAX_REDIRECTS = 5;
const MAX_PLAYLIST = 5 * 1024 * 1024;
const PRIVATE_HOST =
  /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[)|(^|\.)(localhost|local|internal|lan|home)\.?$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

class ProxyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export default {
  async fetch(request, env) {
    const here = new URL(request.url);
    if (!here.pathname.startsWith('/proxy/')) return env.ASSETS.fetch(request);

    const origin = request.headers.get('Origin');
    const external = !!origin && origin !== here.origin;
    const headers = new Headers({
      // O conteúdo vem de terceiros, mas sai do endereço do site: nunca pode ser executado como página ou script dele.
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      Vary: 'Origin',
    });
    const refuse = (status, message) => new Response(message, { status, headers });

    if (external) {
      const allowed = (env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim());
      if (!allowed.includes(origin)) return refuse(403, 'Origem não permitida');
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      headers.set('Access-Control-Allow-Headers', 'Range');
      headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    } else {
      // Navegadores antigos e o player do iPhone não enviam Sec-Fetch-*; quem envia precisa vir do próprio site.
      const site = request.headers.get('Sec-Fetch-Site');
      const dest = request.headers.get('Sec-Fetch-Dest') ?? '';
      if ((site && site !== 'same-origin') || /^(document|i?frame|embed|object|script|.*worker|style)$/.test(dest)) return refuse(403, 'Origem não permitida');
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (request.method !== 'GET' && request.method !== 'HEAD') return refuse(405, 'Método não permitido');

    try {
      const { response, url } = await open(here.searchParams.get('url') ?? '', request, here.host);
      const type = response.headers.get('Content-Type') ?? '';
      if (here.searchParams.get('hls') === '1' && response.ok) {
        const text = await readPlaylist(response);
        headers.set('Content-Type', 'application/vnd.apple.mpegurl');
        return new Response(rewritePlaylist(text, url, here.origin + here.pathname), { headers });
      }
      for (const name of ['Content-Range', 'Accept-Ranges']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      if (type) headers.set('Content-Type', /html|xhtml/i.test(type) ? 'text/plain; charset=utf-8' : type);
      if (/^image\//i.test(type) && response.ok) headers.set('Cache-Control', 'private, max-age=86400');
      // O corpo chega já descompactado: o tamanho só vale se a origem não compactou.
      const length = response.headers.get('Content-Length');
      if (length && !response.headers.get('Content-Encoding')) headers.set('Content-Length', length);
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      return error instanceof ProxyError ? refuse(error.status, error.message) : refuse(502, 'Servidor de origem inacessível');
    }
  },
};

/** Abre o endereço seguindo os redirecionamentos um a um: cada destino é conferido de novo. */
async function open(address, request, ownHost) {
  const headers = { 'User-Agent': 'TuiTV', Accept: '*/*' };
  for (const name of ['Range', 'If-Range']) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new ProxyError(400, 'Parâmetro url inválido');
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!/^https?:$/.test(url.protocol) || PRIVATE_HOST.test(url.hostname) || url.host === ownHost) throw new ProxyError(400, 'Endereço não permitido');
    // O fetch dos Workers não aceita endereços IP, comuns em servidores de IPTV: esses vão por conexão TCP.
    const response =
      IPV4.test(url.hostname) && url.protocol === 'http:'
        ? await fetchByIp(url, request.method, headers)
        : await fetch(url, { method: request.method, headers, redirect: 'manual' });
    const location = response.headers.get('Location');
    if (response.status < 300 || response.status >= 400 || !location) return { response, url };
    await response.body?.cancel().catch(() => undefined);
    url = new URL(location, url);
  }
  throw new ProxyError(502, 'Redirecionamentos demais');
}

/** Cliente HTTP mínimo. HTTP/1.0: a resposta vem inteira até o fim da conexão, sem partes a decodificar. */
async function fetchByIp(url, method, headers) {
  const { connect } = await import('cloudflare:sockets');
  const socket = connect({ hostname: url.hostname, port: Number(url.port) || 80 });
  const writer = socket.writable.getWriter();
  const lines = [`${method} ${url.pathname}${url.search} HTTP/1.0`, `Host: ${url.host}`, 'Connection: close'];
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
  await writer.write(new TextEncoder().encode(`${lines.join('\r\n')}\r\n\r\n`));
  writer.releaseLock();

  const reader = socket.readable.getReader();
  let data = new Uint8Array(0);
  let end = -1;
  while (end < 0) {
    const { done, value } = await reader.read();
    if (done || data.length > 65536) {
      socket.close().catch(() => undefined);
      throw new ProxyError(502, 'Resposta inválida do servidor');
    }
    const joined = new Uint8Array(data.length + value.length);
    joined.set(data);
    joined.set(value, data.length);
    data = joined;
    end = headerEnd(data);
  }
  reader.releaseLock();

  const [statusLine, ...rest] = new TextDecoder('latin1').decode(data.subarray(0, end)).split('\r\n');
  const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(statusLine)?.[1]);
  const received = new Headers();
  for (const line of rest) {
    const at = line.indexOf(':');
    try {
      if (at > 0) received.append(line.slice(0, at).trim(), line.slice(at + 1).trim());
    } catch {
      /* cabeçalho malformado: ignora */
    }
  }
  if (!(status >= 200 && status < 600) || /chunked/i.test(received.get('Transfer-Encoding') ?? '')) {
    socket.close().catch(() => undefined);
    throw new ProxyError(502, 'Resposta inválida do servidor');
  }
  if (method === 'HEAD' || status === 204 || status === 304) {
    socket.close().catch(() => undefined);
    return new Response(null, { status, headers: received });
  }
  // O restante é repassado pelo próprio runtime (pipeTo), sem gastar CPU do Worker durante o vídeo.
  const { readable, writable } = new IdentityTransformStream();
  const leftover = data.subarray(end + 4);
  void (async () => {
    if (leftover.length) {
      const out = writable.getWriter();
      await out.write(leftover);
      out.releaseLock();
    }
    await socket.readable.pipeTo(writable);
  })().catch(() => socket.close().catch(() => undefined));
  return new Response(readable, { status, headers: received });
}

function headerEnd(data) {
  for (let i = 0; i + 3 < data.length; i++) if (data[i] === 13 && data[i + 1] === 10 && data[i + 2] === 13 && data[i + 3] === 10) return i;
  return -1;
}

/** Lê uma playlist HLS; interrompe logo se o conteúdo for outra coisa (um vídeo ao vivo não tem fim). */
async function readPlaylist(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (value) text += decoder.decode(value, { stream: true });
    const start = text.trimStart();
    if ((start.length >= 7 || done) && !start.startsWith('#EXTM3U')) {
      await reader.cancel().catch(() => undefined);
      throw new ProxyError(415, 'Não é uma playlist HLS');
    }
    if (done) return text;
    if (text.length > MAX_PLAYLIST) {
      await reader.cancel().catch(() => undefined);
      throw new ProxyError(413, 'Playlist grande demais');
    }
  }
}

/** Faz variantes, segmentos, chaves e legendas de uma playlist HLS passarem pelo proxy. */
export function rewritePlaylist(text, base, endpoint) {
  const through = (uri, playlist) => {
    let target;
    try {
      target = new URL(uri, base);
    } catch {
      return uri;
    }
    // data:, skd: (DRM) etc. ficam como estão.
    if (!/^https?:$/.test(target.protocol)) return uri;
    return `${endpoint}?url=${encodeURIComponent(target.href)}${playlist ? '&hls=1' : ''}`;
  };
  let variant = false;
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#')) {
      // Baixa latência exige parâmetros extras na playlist, que não chegariam à origem.
      if (line.startsWith('#EXT-X-SERVER-CONTROL')) continue;
      if (line.startsWith('#EXT-X-STREAM-INF')) variant = true;
      const playlist = /^#EXT-X-(MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(line);
      out.push(line.startsWith('#EXT-X-') ? line.replace(/\bURI="([^"]+)"/g, (_, uri) => `URI="${through(uri, playlist)}"`) : line);
    } else if (line) {
      out.push(through(line, variant));
      variant = false;
    }
  }
  return `${out.join('\n')}\n`;
}
