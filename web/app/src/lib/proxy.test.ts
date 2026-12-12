import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { rewritePlaylist } from '../../cors-proxy/worker.js';

const SITE = 'https://tuitv.example';
const env = { ASSETS: { fetch: async () => new Response('site') }, ALLOWED_ORIGINS: 'http://localhost:3000' };
const call = (target: string, headers: Record<string, string> = {}, extra = ''): Promise<Response> =>
  worker.fetch(new Request(`${SITE}/proxy/?url=${encodeURIComponent(target)}${extra}`, { headers }), env);
const upstream = (handler: (url: string, init: RequestInit) => Response) => {
  const mock = vi.fn(async (url: URL, init: RequestInit) => handler(String(url), init));
  vi.stubGlobal('fetch', mock);
  return mock;
};
afterEach(() => vi.unstubAllGlobals());

describe('proxy do Cloudflare', () => {
  it('entrega o site fora de /proxy/', async () => {
    expect(await (await worker.fetch(new Request(`${SITE}/live/`), env)).text()).toBe('site');
  });

  it('repassa a lista http:// e o trecho pedido de um vídeo', async () => {
    const mock = upstream(() => new Response('abc', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-2/9', 'Set-Cookie': 'x=1' } }));
    const response = await call('http://iptv.example:8080/a.mp4', { Range: 'bytes=0-2', 'Sec-Fetch-Site': 'same-origin' });
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe('bytes 0-2/9');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(String(mock.mock.calls[0]![0])).toBe('http://iptv.example:8080/a.mp4');
    expect((mock.mock.calls[0]![1].headers as Record<string, string>).Range).toBe('bytes=0-2');
  });

  it('recusa outros sites e abrir o endereço como página; aceita as origens liberadas', async () => {
    upstream(() => new Response('ok'));
    expect((await call('http://a.example/', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    expect((await call('http://a.example/', { Origin: 'https://outro.example' })).status).toBe(403);
    expect((await call('http://a.example/', { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'document' })).status).toBe(403);
    const dev = await call('http://a.example/', { Origin: 'http://localhost:3000' });
    expect(dev.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:3000');
  });

  it('nunca entrega HTML de terceiros como página do site', async () => {
    upstream(() => new Response('<script>1</script>', { headers: { 'Content-Type': 'text/html' } }));
    const response = await call('http://a.example/');
    expect(response.headers.get('Content-Type')).toContain('text/plain');
    expect(response.headers.get('Content-Security-Policy')).toContain('sandbox');
  });

  it.each(['http://127.0.0.1/', 'http://192.168.0.10:8080/', 'http://[::1]/', 'http://roteador.local/', 'http://2130706433/', `${SITE}/proxy/?url=x`, 'ftp://a.example/'])(
    'não acessa %s',
    async (target) => {
      const mock = upstream(() => new Response('segredo'));
      expect((await call(target)).status).toBe(400);
      expect(mock).not.toHaveBeenCalled();
    },
  );

  it('confere também o destino dos redirecionamentos', async () => {
    const mock = upstream(() => new Response(null, { status: 302, headers: { Location: 'http://10.0.0.1/' } }));
    expect((await call('http://a.example/')).status).toBe(400);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('playlist HLS: usa o endereço final do redirecionamento e recusa outro conteúdo', async () => {
    upstream((url) => (url.includes('final') ? new Response('#EXTM3U\n#EXTINF:6,\nseg1.ts\n') : new Response(null, { status: 302, headers: { Location: 'http://b.example/final/i.m3u8' } })));
    const text = await (await call('http://a.example/i.m3u8', {}, '&hls=1')).text();
    expect(text).toContain(`${SITE}/proxy/?url=${encodeURIComponent('http://b.example/final/seg1.ts')}`);
    upstream(() => new Response('<html>'));
    expect((await call('http://a.example/i.m3u8', {}, '&hls=1')).status).toBe(415);
  });

  it('reescreve variantes, áudio, chaves e segmentos', () => {
    const out: string = rewritePlaylist(
      [
        '#EXTM3U',
        '#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1',
        'baixa/i?x=1',
        '#EXT-X-KEY:METHOD=AES-128,URI="/k.key"',
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm"',
        '#EXTINF:6,Título',
        'https://cdn.example/s.ts',
      ].join('\r\n'),
      'http://a.example/live/i.m3u8',
      '/proxy/',
    );
    const p = (url: string) => `/proxy/?url=${encodeURIComponent(url)}`;
    expect(out.split('\n')).toEqual([
      '#EXTM3U',
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="${p('http://a.example/live/audio.m3u8')}&hls=1"`,
      '#EXT-X-STREAM-INF:BANDWIDTH=1',
      `${p('http://a.example/live/baixa/i?x=1')}&hls=1`,
      `#EXT-X-KEY:METHOD=AES-128,URI="${p('http://a.example/k.key')}"`,
      '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://drm"',
      '#EXTINF:6,Título',
      p('https://cdn.example/s.ts'),
      '',
    ]);
  });
});
