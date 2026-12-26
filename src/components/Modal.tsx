import type { ReactNode } from 'react';

export function Modal({ labelledBy, children }: { labelledBy: string; children: ReactNode }) {
  return (
    <div className="modal-backdrop">
      <section className="modal panel" role="dialog" aria-modal="true" aria-labelledby={labelledBy}>
        {children}
      </section>
    </div>
  );
}
