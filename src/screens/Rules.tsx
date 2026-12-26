import { useEffect, useState } from 'react';
import { Modal } from '../components/Modal';
import { rulesWindow } from '../schedule';
import type { Rules } from '../types';

export function RulesView({ rules, onRead }: { rules: Rules; onRead?: () => void }) {
  return (
    <>
      <p className="muted">{rulesWindow()}</p>
      <div
        className="rules-reader"
        tabIndex={0}
        onScroll={(e) => {
          const box = e.currentTarget;
          if (box.scrollHeight - box.scrollTop - box.clientHeight < 20) onRead?.();
        }}
      >
        {rules.text
          .split('\n\n')
          .map((paragraph, i) =>
            paragraph.startsWith('#') ? (
              <h3 key={i}>{paragraph.replace(/^#+ /, '')}</h3>
            ) : (
              <p key={i}>{paragraph}</p>
            ),
          )}
        <button type="button" className="secondary" onClick={onRead}>
          I’ve finished reading the rules
        </button>
      </div>
    </>
  );
}

export function RulesDialog({ rules, onClose }: { rules: Rules | null; onClose: () => void }) {
  return (
    <Modal labelledBy="rules-title">
      <div className="section-title">
        <h2 id="rules-title">The competition rules</h2>
        <button className="quiet" onClick={onClose} aria-label="Close rules">
          ✕
        </button>
      </div>
      {rules ? <RulesView rules={rules} /> : <p>Loading…</p>}
    </Modal>
  );
}

/** Shown to a signed-in player until they accept the current rules. */
export function ConsentDialog({
  rules,
  busy,
  onAccept,
}: {
  rules: Rules;
  busy: boolean;
  onAccept: (version: string) => Promise<void>;
}) {
  const [read, setRead] = useState(false);
  const [agreed, setAgreed] = useState(false);
  // A newer version has to be read again.
  useEffect(() => {
    setRead(false);
    setAgreed(false);
  }, [rules.version]);
  return (
    <Modal labelledBy="updated-rules">
      <h2 id="updated-rules">The competition rules have changed.</h2>
      <p className="muted">Please read them. Accept the updated rules to continue trading.</p>
      <RulesView rules={rules} onRead={() => setRead(true)} />
      <label className="check">
        <input
          type="checkbox"
          disabled={!read}
          checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)}
        />
        <span>I’ve read and agree to the updated competition rules.</span>
      </label>
      <button
        className="primary"
        disabled={!agreed || !read || busy}
        onClick={() => void onAccept(rules.version)}
      >
        Accept updated rules
      </button>
    </Modal>
  );
}
