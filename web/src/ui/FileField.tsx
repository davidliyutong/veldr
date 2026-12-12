// A file chosen from this computer
// (docs/features/52-ui-components.md#choosing-a-control): a button that opens
// the system's chooser and the name of the file chosen, in place of the
// browser's own file field, whose look and words are the browser's and follow
// neither the tokens nor the UI's language. The file input itself is hidden
// and reset after each choice, so choosing the same file again is a change
// too; a chooser closed without a choice keeps the file shown.
import { useId, useRef, type ReactElement } from 'react';
import { FileUp } from 'lucide-react';
import { t } from '../i18n/kit';
import { disabledTriggerProps, type DisabledReason } from './disabled';
import { Tooltip } from './Tooltip';

type Data = { [key: `data-${string}`]: string | undefined };

export interface FileFieldProps extends Data {
  /** Its accessible name: what the file is for. */
  label: string;
  /** The kinds of file offered (the input's accept). */
  accept?: string;
  /** The file chosen, shown by its name; none yet while undefined. */
  value?: { name: string };
  /** A file was chosen. */
  onChange(file: File): void;
  /** The button's text; "Choose File…" by default. */
  buttonLabel?: string;
  disabledReason?: DisabledReason;
  className?: string;
}

export function FileField({
  label,
  accept,
  value,
  onChange,
  buttonLabel,
  disabledReason,
  className,
  ...data
}: FileFieldProps): ReactElement {
  const input = useRef<HTMLInputElement>(null);
  const nameId = useId();
  return (
    <div {...data} className={['ui-file-field', className].filter(Boolean).join(' ')} role="group" aria-label={label}>
      <Tooltip disabledReason={disabledReason}>
        <button
          type="button"
          className="sm"
          aria-describedby={nameId}
          data-file-choose=""
          onClick={() => input.current?.click()}
          {...disabledTriggerProps(disabledReason)}
        >
          <FileUp aria-hidden />
          {buttonLabel ?? t('ui.file.choose')}
        </button>
      </Tooltip>
      <span id={nameId} className="ui-file-name" data-empty={value ? undefined : ''}>
        {value?.name ?? t('ui.file.none')}
      </span>
      <input
        ref={input}
        type="file"
        accept={accept}
        hidden
        tabIndex={-1}
        aria-hidden="true"
        data-file-input=""
        onChange={(e) => {
          const file = e.target.files?.[0];
          // The same file chosen again is a change next time too.
          e.target.value = '';
          if (file) onChange(file);
        }}
      />
    </div>
  );
}
