import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { authorizeSSO, getSystems } from '../../api/systems';
import type { System } from '../../api/systems';
import { appLinkProps, useLaunchLinks } from '../../pwa/ngaLaunch';
import { AppSwitcher } from '../appSwitcher/AppSwitcher';

const MIS_HOME = ((import.meta.env.VITE_MIS_HOME_URL as string | undefined) || 'https://mis.amashuri.com').replace(/\/+$/, '');

/** Tendo's app switcher: the shared card, fed with the person's systems
 *  (/api/sso/systems, proxied from Amashuri) and SSO links. */
export const AppsSwitcher: React.FC = () => {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [systems, setSystems] = useState<System[] | null>(null);

  useEffect(() => {
    getSystems().then(setSystems).catch(() => setSystems([]));
  }, []);

  const others = useMemo(
    () => (systems ?? []).filter((s) => s.client_id !== import.meta.env.VITE_SSO_CLIENT_ID),
    [systems],
  );
  // Real links, so Chrome can open each app in its installed window (src/pwa/ngaLaunch.ts).
  const { tileProps } = useLaunchLinks(others, open, (clientId, redirectUri, state) =>
    authorizeSSO(clientId, redirectUri, 'code', state),
  );
  const close = () => setOpen(false);

  return (
    <AppSwitcher
      current="discipline_attendance"
      loading={systems === null}
      open={open}
      onOpenChange={setOpen}
      onHome={() => navigate('/welcome')}
      installLink={appLinkProps(`${MIS_HOME}/apps`)}
      apps={
        systems === null
          ? []
          : [
              // Amashuri is the hub: it isn't in its own list of systems.
              { id: 'mis', name: 'Amashuri', clientId: 'mis', link: appLinkProps(MIS_HOME, close) },
              ...others.map((s) => ({
                id: String(s.system_id),
                name: s.name,
                description: s.description,
                iconUrl: s.icon_url,
                clientId: s.client_id,
                link: tileProps(s, close),
              })),
            ]
      }
    />
  );
};
