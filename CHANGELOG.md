# Changelog

## 0.2.2 - 2026-12-25

Security fixes. There is nothing to do in Apple Home after updating.

### Security
- Enphase's certificate is always checked before your password is sent. Before, another plugin or a setting that turned off certificate checks for all of Homebridge turned them off here too.
- Once the plugin has used a secure connection to your Envoy, it no longer falls back to an unsecured one, which could be used to show false readings.
- Impossible power readings, above 100 kW, are ignored. One absurd battery reading could ruin the energy totals for good.
- Text from the Envoy is cleaned and shortened before it is logged, so a fake Envoy can't add fake lines or flood the log.

## 0.2.1 - 2026-12-24

Fixes from a full review of the code. There is nothing to do in Apple Home after updating.

### Fixed
- If the energy totals can't be saved, such as on a full disk, the tiles keep updating instead of freezing on old numbers.
- One bad reply from the batteries no longer blanks House and Battery for up to an hour.
- When a tile goes blank, the log now always says why, and says when the readings are back.
- A damaged totals file no longer resets the energy totals without a word. A backup copy is kept and used instead.
- A single false meter reading no longer adds energy that was never used.
- A problem with one tile no longer stops the others from updating.
- The Enphase access token is renewed days before it runs out, and the old one stays in use if Enphase can't be reached.
- When Enphase's sign-in service is busy, the plugin waits up to an hour before trying again.

### Security
- The plugin remembers your Envoy's certificate and sends nothing to a device that shows a different one. If an Envoy firmware update changes it, the log gives a code to paste into the new **Envoy certificate code** setting.
- A crafted reply from a fake Envoy can no longer hang the plugin.
- Releases are now built separately from the step that is allowed to publish to npm.

### Changed
- Totals are saved every 5 minutes and at shutdown instead of at every reading, which is kinder to SD cards.
- The connection to the Envoy stays open between readings, if the Envoy allows it.
- Live power is rounded to whole watts.

## 0.2.0 - 2026-12-24

### Added
- **House** tile showing what the house is using. It is worked out from grid, solar and battery, and is now the main meter, so Apple Home shows it as All Home.
- **Battery** tile: positive when charging, negative when discharging. Its energy totals are estimates added up from live power.
- Settings to show or hide House and Battery.

### Changed
- **Grid** is now an ordinary tile instead of the main meter. It is still positive when importing and negative when exporting.

### After updating
- Remove the plugin's bridge from Apple Home, then add it again with its Matter code.

## 0.1.1 - 2026-12-24

- New versions are now published to npm automatically.
- Updated the install steps in the README.

## 0.1.0 - 2026-12-24

- First version: grid and solar in Apple Home's Energy view.
