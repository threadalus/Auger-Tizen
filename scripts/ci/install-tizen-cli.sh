#!/usr/bin/env bash
# Install the pinned Tizen SDK Web CLI on an Ubuntu CI runner and put `tizen` on the PATH.
# Usage: scripts/ci/install-tizen-cli.sh [install directory, default ~/tizen-sdk]
set -euo pipefail

readonly INSTALLER_URL="https://download.tizen.org/sdk/Installer/tizen-sdk_10.0/web-cli_Tizen_SDK_10.0_ubuntu-64.bin"
readonly INSTALLER_SHA256="65d2a569cbf0351dca4b94254f2c642d49195ac4964e08a76b4eaabc9ce4bed0"
# SDK 10.0 ships a Tizen Developers CA that expired on 1 January 2027; this package has the renewed one.
readonly CERTIFICATES_URL="https://download.tizen.org/sdk/tizenstudio/official/binary/certificate-generator_0.1.6_ubuntu-64.zip"
readonly CERTIFICATES_SHA256="f7daac0c05abe9551b184ad9089f4de6eb92abd246a2d40dafa3e836d7f1fa44"
install_dir="${1:-${HOME}/tizen-sdk}"

installer="$(mktemp)"
certificates="$(mktemp -d)"
trap 'rm -rf "${installer}" "${certificates}"' EXIT
curl -fsSL --retry 3 -o "${installer}" "${INSTALLER_URL}"
echo "${INSTALLER_SHA256}  ${installer}" | sha256sum --check --quiet -
chmod +x "${installer}"
"${installer}" --accept-license "${install_dir}"

curl -fsSL --retry 3 -o "${certificates}/package.zip" "${CERTIFICATES_URL}"
echo "${CERTIFICATES_SHA256}  ${certificates}/package.zip" | sha256sum --check --quiet -
unzip -q "${certificates}/package.zip" 'data/*' -d "${certificates}"
cp -R "${certificates}/data/." "${install_dir}/"

cli_dir="${install_dir}/tools/ide/bin"
if [[ ! -x "${cli_dir}/tizen" ]]; then
    echo "error: the installer did not create ${cli_dir}/tizen." >&2
    exit 1
fi
if [[ -n "${GITHUB_PATH:-}" ]]; then
    echo "${cli_dir}" >> "${GITHUB_PATH}"
fi
"${cli_dir}/tizen" version
