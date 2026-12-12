import { useCallback, useEffect, useState } from 'react';
import { isTv } from './platform';

interface InstallPrompt extends Event {
  prompt: () => Promise<void>;
}

declare global {
  interface Window {
    /** Guardado por um script no <head> (layout.tsx): o evento pode chegar antes do React. */
    __tuitvInstall?: InstallPrompt | null;
  }
}

const DISMISSED = 'tuitv-install-dismissed';

const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** iPhone e iPad (o iPad se apresenta como Mac, mas com tela de toque). */
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/**
 * Instalação da PWA. `prompt`: o navegador abre a própria janela de instalação (Android e computador);
 * `ios`: não há janela, só o passo a passo do menu Compartilhar; `null`: já instalado ou sem suporte.
 */
export function useInstall() {
  const [mode, setMode] = useState<'prompt' | 'ios' | null>(null);
  const [dismissed, setDismissed] = useState(true);

  useEffect(() => {
    if (isTv() || isStandalone()) return;
    try {
      setDismissed(localStorage.getItem(DISMISSED) === '1');
    } catch {
      setDismissed(false);
    }
    if (window.__tuitvInstall) setMode('prompt');
    else if (isIos()) setMode('ios');
    const onPrompt = (event: Event) => {
      event.preventDefault();
      window.__tuitvInstall = event as InstallPrompt;
      setMode('prompt');
    };
    const onInstalled = () => {
      window.__tuitvInstall = null;
      setMode(null);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  /** Cada evento só abre a janela uma vez; se o usuário recusar, o navegador decide quando oferecer de novo. */
  const prompt = useCallback(() => {
    const event = window.__tuitvInstall;
    window.__tuitvInstall = null;
    setMode(null);
    void event?.prompt().catch(() => undefined);
  }, []);

  const dismiss = useCallback(() => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISSED, '1');
    } catch {
      /* sem armazenamento: volta a aparecer na próxima visita */
    }
  }, []);

  return { mode, dismissed, prompt, dismiss };
}
