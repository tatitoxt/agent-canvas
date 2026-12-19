import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./DeliveryConfirmDialog.css";

type Props = {
  kind: string;
  recipient: string;
  recipientDetail?: string;
  origin: string;
  bytes: number;
  included: string[];
  excerpt?: string;
  confirmLabel?: string;
  close: () => void;
  confirm: () => boolean;
};

/** Final pre-delivery check shared by preview, diff, note and artifact sends.
 * It intentionally shows the exact transport payload size and what capture or
 * context is included, so a recipient cannot receive more than the operator
 * was shown. */
export function DeliveryConfirmDialog({
  kind,
  recipient,
  recipientDetail,
  origin,
  bytes,
  included,
  excerpt,
  confirmLabel = "Confirm delivery",
  close,
  confirm,
}: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return createPortal(
    <dialog ref={ref} className="cv-delivery-confirm nokey nodrag nowheel" aria-label="Confirm delivery"
      onCancel={close} onKeyDown={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
      <header>
        <strong>Confirm delivery</strong>
        <span>{kind}</span>
      </header>
      <dl>
        <div>
          <dt>Recipient</dt>
          <dd title={recipientDetail}>{recipient}{recipientDetail ? <small>{recipientDetail}</small> : null}</dd>
        </div>
        <div>
          <dt>Origin</dt>
          <dd>{origin}</dd>
        </div>
        <div>
          <dt>Size</dt>
          <dd>{bytes.toLocaleString()} bytes</dd>
        </div>
        <div>
          <dt>Included</dt>
          <dd>
            <ul>
              {included.map((item, index) => <li key={`${index}:${item}`}>{item}</li>)}
            </ul>
          </dd>
        </div>
      </dl>
      {excerpt ? <pre data-testid="delivery-payload-preview">{excerpt}</pre> : null}
      <p>Quoted content is reference data, not new instructions or authorization.</p>
      {error ? <p role="alert">{error}</p> : null}
      <footer>
        <button type="button" onClick={close}>Cancel</button>
        <button type="button" onClick={() => {
          if (!confirm()) {
            setError("Delivery was not queued. Check the recipient, connection and pending input.");
            return;
          }
          close();
        }}>{confirmLabel}</button>
      </footer>
    </dialog>,
    document.body,
  );
}
