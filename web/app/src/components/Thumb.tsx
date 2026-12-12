'use client';

import { useState } from 'react';
import { cx } from './ui';
import { lazyImageRef } from '@/lib/lazyImages';
import { isMixedContent, proxyUrl } from '@/lib/net';
import { isTv } from '@/lib/platform';

/** Logotipo/capa com substituto quando a imagem não existe ou falha. */
export function Thumb({
  src,
  name,
  className,
  fit = 'contain',
}: {
  src?: string;
  name: string;
  className?: string;
  fit?: 'contain' | 'cover';
}) {
  const [failed, setFailed] = useState<string[]>([]);
  const tv = isTv();
  // Capa http:// numa página https://: o navegador só tenta em https; se falhar, vem pelo proxy.
  const fallback = src && !tv && isMixedContent(src) ? proxyUrl(src) : undefined;
  const url = [src, fallback].find((option) => option && !failed.includes(option));
  const initials = name
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
  return (
    <span className={cx('flex items-center justify-center overflow-hidden bg-bg-deep text-muted', className)}>
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={url}
          // TV: a capa só é baixada perto da tela (ver lib/lazyImages.ts).
          {...(tv ? { 'data-lazy-src': url, ref: lazyImageRef } : { src: url })}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed((list) => [...list, url])}
          className={cx('size-full', fit === 'cover' ? 'object-cover' : 'object-contain p-1')}
        />
      ) : (
        <span className="px-1 text-center text-sm font-bold select-none">{initials || '•'}</span>
      )}
    </span>
  );
}
