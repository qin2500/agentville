// Worlds: the package bundles agentville.base and agentville.fantasy; Agentville's own mods/<id>/ folders (listed in
// the generated mods/index.js) are added to the same registry once, here.
import { registerWorlds, listMods } from '@matthxie/switchboard-city/engine';
import HOST_MODS from '../../mods/index.js';

registerWorlds(HOST_MODS);

/** Every registered world, bundled and Agentville's own: [mod]. */
export const listWorlds = () => listMods();
