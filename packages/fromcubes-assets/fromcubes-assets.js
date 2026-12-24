/**
 * Add-on: Fromcubes Assets — static files (models, textures, fonts…) served
 * publicly at `<httpNodeRoot>/fromcubes/public/`, managed from a sidebar tab
 * in the editor (fromcubes-assets.html). Files live in
 * `<userDir>/fromcubes/public/`.
 *
 * A Node-RED plugin, loaded by Node-RED itself (package.json → node-red →
 * plugins). Its admin routes use the core's gates through the core's `api`
 * export, so they share its permission scopes, CSRF check and rate-limit
 * buckets.
 */

const os = require("os");
const path = require("path");
const { createAdminSecurity, loadExpress } = require("@aaqu/fromcubes-react/api");
const { registerAssets } = require("./assets");
const { createAssetsSettings } = require("./assets-settings");

module.exports = function (RED) {
  const { csrfGuard, rateLimit } = createAdminSecurity(RED);
  const userDir = RED.settings.userDir || path.join(os.homedir(), ".node-red");
  registerAssets(RED, loadExpress(), path.join(userDir, "fromcubes", "public"), {
    csrfGuard,
    rateLimit,
    settings: createAssetsSettings(RED, { storeFile: path.join(userDir, "fromcubes", "assets.json") }),
  });
  // A plugin with no type: registered so Node-RED lists it with its module
  // and loads fromcubes-assets.html into the editor.
  RED.plugins.registerPlugin("fromcubes-assets", {});
};
