# Changelog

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
