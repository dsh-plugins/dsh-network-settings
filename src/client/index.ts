import { defaultConfigRoutePrefix } from '@dsh-plugin/dsh-config-api';
import { createConfigClientPlugin } from '@dsh-plugin/dsh-config-api/client';

export const { name, inject, apply } = createConfigClientPlugin({
  ids: ['dsh-network-settings-policy', 'dsh-network-settings-connection'],
  prefix: defaultConfigRoutePrefix('dsh-network-settings'),
  packageName: '@dsh-plugin/dsh-network-settings',
});
