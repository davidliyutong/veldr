import { LoaderCircle } from 'lucide-react';

/** Work in progress: the one busy animation. Unlabelled it is decoration
 * beside a text that says what runs; labelled it says so itself. */
export function Spinner({ label, className }: { label?: string; className?: string }) {
  return (
    <LoaderCircle
      className={`spin ui-spinner ${className ?? ''}`.trim()}
      aria-label={label}
      role={label ? 'img' : undefined}
      aria-hidden={label ? undefined : true}
    />
  );
}
