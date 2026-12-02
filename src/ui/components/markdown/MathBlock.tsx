/// <reference types="vite/client" />
import React, { useEffect, useMemo, useState } from 'react';

type KatexModule = typeof import('katex');

let cachedKatex: KatexModule | null = null;
let katexLoadPromise: Promise<KatexModule> | null = null;

function loadKatex(): Promise<KatexModule> {
  if (cachedKatex) return Promise.resolve(cachedKatex);
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ]).then(([mod]) => {
      const resolved =
        (mod as unknown as { default?: KatexModule }).default ??
        (mod as unknown as KatexModule);
      cachedKatex = resolved;
      return resolved;
    });
  }
  return katexLoadPromise;
}

export interface MathBlockProps {
  tex: string;
  displayMode?: boolean;
  className?: string;
}

const MathBlock: React.FC<MathBlockProps> = ({
  tex,
  displayMode = false,
  className,
}) => {
  const [katexMod, setKatexMod] = useState<KatexModule | null>(() => cachedKatex);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    if (katexMod) return;
    let cancelled = false;
    void loadKatex()
      .then((mod) => {
        if (!cancelled) setKatexMod(mod);
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [katexMod]);

  const renderedHtml = useMemo(() => {
    if (!katexMod) return null;
    try {
      return katexMod.renderToString(tex, {
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        output: 'htmlAndMathml',
      });
    } catch {
      return null;
    }
  }, [katexMod, tex, displayMode]);

  if (!renderedHtml || loadFailed) {
    if (displayMode) {
      return (
        <div className={`md-math-block md-math-loading ${className ?? ''}`}>
          <code>{`$$\n${tex}\n$$`}</code>
        </div>
      );
    }
    return (
      <span className={`md-math md-math-loading ${className ?? ''}`}>
        {`$${tex}$`}
      </span>
    );
  }

  if (displayMode) {
    return (
      <div
        className={`md-math-block md-math-rendered ${className ?? ''}`}
        dangerouslySetInnerHTML={{ __html: renderedHtml }}
      />
    );
  }

  return (
    <span
      className={`md-math md-math-rendered ${className ?? ''}`}
      dangerouslySetInnerHTML={{ __html: renderedHtml }}
    />
  );
};

export default React.memo(MathBlock);
