// A value shown with a copy button (a path, a command, a key) in a
// monospace box; the button is the kit's (packages/ui/src/ui/CopyButton.tsx).
import { CopyButton } from '@workspace/ui';

export { CopyButton };

/** A value to copy: monospace, wrapped anywhere, with its copy button. */
export function CopyValue({ value, label, testId }: { value: string; label?: string; testId?: string }) {
  return (
    <div className="remote-value">
      <code className="remote-mono" data-testid={testId}>
        {value}
      </code>
      <CopyButton text={value} label={label} />
    </div>
  );
}
