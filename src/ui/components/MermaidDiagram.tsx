import mermaid from 'mermaid';
import { createEffect, createSignal, Show } from 'solid-js';

let mermaidInitialized = false;
let renderCounter = 0;

function ensureMermaidInit() {
  if (mermaidInitialized) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'neutral',
    fontFamily: 'Plus Jakarta Sans, system-ui, sans-serif',
    flowchart: {
      useMaxWidth: true,
      htmlLabels: false,
      curve: 'basis',
    },
    sequence: {
      useMaxWidth: true,
      wrap: true,
    },
  });
  mermaidInitialized = true;
}

function mountSafeSvg(container: HTMLDivElement, svgMarkup: string, title: string): boolean {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(svgMarkup, 'image/svg+xml');
  const parserError = parsed.querySelector('parsererror');
  const root = parsed.documentElement;
  if (parserError || !root || root.tagName.toLowerCase() !== 'svg') {
    return false;
  }
  for (const scriptEl of Array.from(root.querySelectorAll('script'))) {
    scriptEl.remove();
  }
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', `Diagram: ${title}`);
  root.style.maxWidth = '100%';
  root.style.height = 'auto';
  container.replaceChildren(document.importNode(root, true));
  return true;
}

export interface MermaidDiagramProps {
  id: string;
  title: string;
  code: string;
}

export function MermaidDiagram(props: MermaidDiagramProps) {
  let hostEl: HTMLDivElement | undefined;
  const [renderError, setRenderError] = createSignal<string | null>(null);
  const [rendering, setRendering] = createSignal(true);
  const [showSource, setShowSource] = createSignal(false);
  const [copied, setCopied] = createSignal(false);

  createEffect(
    () => ({ id: props.id, title: props.title, code: props.code }),
    ({ id, title, code }) => {
      let cancelled = false;
      setRendering(true);
      setRenderError(null);
      ensureMermaidInit();

      const uniqueId = `mmd-${id.replace(/[^a-zA-Z0-9_-]/g, '')}-${++renderCounter}`;
      void mermaid
        .render(uniqueId, code)
        .then(({ svg }) => {
          if (cancelled || !hostEl) return;
          const ok = mountSafeSvg(hostEl, svg, title);
          if (!ok) {
            setRenderError('Nepodařilo se bezpečně zpracovat vygenerovaný SVG diagram.');
          }
          setRendering(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setRenderError(err instanceof Error ? err.message : String(err));
          setRendering(false);
        });

      return () => {
        cancelled = true;
      };
    },
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div class="space-y-3">
      <div class="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => setShowSource((prev) => !prev)}
          class="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded transition-colors whitespace-nowrap cursor-pointer"
        >
          {showSource() ? 'Skrýt Mermaid zdroj' : 'Zobrazit Mermaid zdroj'}
        </button>
        <button
          type="button"
          onClick={() => void handleCopy()}
          class="px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded transition-colors whitespace-nowrap cursor-pointer"
        >
          {copied() ? 'Zkopírováno' : 'Kopírovat Mermaid'}
        </button>
      </div>

      <Show when={renderError()}>
        {(err) => (
          <div role="alert" class="p-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-md">
            Chyba vykreslení diagramu ({props.title}): {err()}
          </div>
        )}
      </Show>

      <div
        data-testid={`mermaid-diagram-${props.id}`}
        class="w-full overflow-x-auto bg-slate-50/70 border border-slate-200 rounded-md p-4 min-h-40 flex items-center justify-center"
      >
        <Show when={rendering()}>
          <span class="text-xs text-slate-500">Vykreslování Mermaid diagramu…</span>
        </Show>
        <div
          ref={(el) => {
            hostEl = el;
          }}
          class={`w-full flex justify-center ${rendering() ? 'hidden' : ''}`}
        />
      </div>

      <Show when={showSource()}>
        <pre class="p-3.5 text-xs font-mono text-slate-800 bg-slate-900/5 border border-slate-200 rounded-md overflow-x-auto leading-relaxed">
          <code>{props.code}</code>
        </pre>
      </Show>
    </div>
  );
}
