// Local AI Desktop
import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { Switch } from '../../ui/switch';
import { acpReadConfig, acpUpsertConfig } from '../../../acp/config';
import { useIntl } from '../../../i18n';
import { generationMessages as m } from '../../generationMessages';
const key = 'GOOSE_NATIVE_MODEL_MODE';
export function NativeModelToggle() {
  const intl = useIntl();
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState(true);
  useEffect(() => {
    void acpReadConfig(key)
      .then((v) => setEnabled(v === true))
      .catch(() => toast.error(intl.formatMessage(m.failure)))
      .finally(() => setPending(false));
  }, [intl]);
  const change = async (value: boolean) => {
    setPending(true);
    try {
      await acpUpsertConfig(key, value);
      setEnabled(value);
    } catch {
      toast.error(intl.formatMessage(m.failure));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="flex items-center justify-between gap-3 px-2 py-2">
      <div>
        <h3 id="native-model-mode" className="text-text-primary">
          {intl.formatMessage(m.native)}
        </h3>
        <p className="mt-0.5 max-w-md text-xs text-text-secondary">
          {intl.formatMessage(m.description)}
        </p>
      </div>
      <Switch
        aria-labelledby="native-model-mode"
        checked={enabled}
        disabled={pending}
        onCheckedChange={change}
        variant="mono"
      />
    </div>
  );
}
