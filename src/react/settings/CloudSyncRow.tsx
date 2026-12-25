import { useEffect, useState, type ReactElement } from 'react';
import { CLOUD_SYNC_STATUS_EVENT } from '../../firebase/cloudSync';
import { getCloudSyncStatus } from '../../firebase/cloudSyncStatus';
import { ACTIVE_EDITION } from '../../platform/appEdition';
import { t } from '../../i18n/t';

export function CloudSyncRow(): ReactElement | null {
  const [status, setStatus] = useState(getCloudSyncStatus);
  useEffect(() => {
    const refresh = () => setStatus(getCloudSyncStatus());
    refresh();
    window.addEventListener(CLOUD_SYNC_STATUS_EVENT, refresh);
    return () => window.removeEventListener(CLOUD_SYNC_STATUS_EVENT, refresh);
  }, []);
  if (ACTIVE_EDITION !== 'pwa') return null;
  const pending = status.state === 'pending';
  const note = { fontSize: '0.85rem', color: 'var(--text-light)', marginTop: 4, lineHeight: 1.6 };
  return (
    <div
      data-testid="cloud-sync-status"
      style={{ padding: '14px 0', borderBottom: '1px solid var(--cell-border)', textAlign: 'left' }}
    >
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 }}>
        <span style={{ fontWeight: 600, fontSize: '1rem', whiteSpace: 'nowrap' }}>{t('cloudSync.label')}</span>
        <span
          style={{
            fontSize: '0.85rem',
            textAlign: 'right',
            color: pending ? 'var(--text-main)' : 'var(--text-light)',
          }}
        >
          {t(`cloudSync.${status.state}`)}
        </span>
      </div>
      {pending && <div style={note}>{t('cloudSync.keepData')}</div>}
      {status.lastSuccessAt !== null && (
        <div style={note}>
          {t('cloudSync.lastSuccess', {
            time: new Date(status.lastSuccessAt).toLocaleString('zh-TW', { dateStyle: 'medium', timeStyle: 'short' }),
          })}
        </div>
      )}
    </div>
  );
}
