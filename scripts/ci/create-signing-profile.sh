#!/usr/bin/env bash
# Create the Tizen security profile CI signs with, and export its name as TIZEN_SECURITY_PROFILE.
# Always generates a fresh author certificate paired with the Tizen SDK's public default
# distributor certificate so public CI artifacts and GitHub Releases never embed personal
# Samsung TV certificates or DUIDs. Apps2Samsung re-signs the .wgt with each user's own
# Samsung certificate; personal sideloading signs locally with TIZEN_SECURITY_PROFILE.
# Prints signing=public to GITHUB_OUTPUT when it is set.
# The certificates stay in $RUNNER_TEMP/tizen-signing for packaging; the workflow removes them.
set -euo pipefail

if ! command -v tizen >/dev/null 2>&1; then
    echo "error: tizen CLI not found; run scripts/ci/install-tizen-cli.sh first." >&2
    exit 1
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sdk_root="$(cd "$(dirname "$(command -v tizen)")/../../.." && pwd)"
work_dir="${RUNNER_TEMP:-$(mktemp -d)}/tizen-signing"
mkdir -p "${work_dir}"
chmod 700 "${work_dir}"

find_one() {
    find "$@" 2>/dev/null | head -n 1 || true
}

# On Linux, `tizen security-profiles add` keeps passwords in the GNOME keyring through
# secret-tool, which a headless runner lacks, so signing later fails with "Invaild password".
# A profiles.xml password attribute that does not end in .pwd is instead decrypted with the
# CLI's own CipherUtil, so this script writes the profile with passwords in that form.
common_jar="$(find_one "${sdk_root}" -name 'org.tizen.common_*.jar')"
slf4j_jar="$(find_one "${sdk_root}" -name 'slf4j-api*.jar')"
if [[ -z "${common_jar}" || -z "${slf4j_jar}" ]]; then
    echo "error: could not find the Tizen common and slf4j jars under ${sdk_root}." >&2
    exit 1
fi
java_bin="${sdk_root}/jdk/bin"
if [[ ! -x "${java_bin}/javac" ]]; then
    java_bin="$(dirname "$(command -v javac)")"
fi
mkdir -p "${work_dir}/classes" # Java 8 javac does not create the -d directory.
"${java_bin}/javac" -nowarn -cp "${common_jar}" -d "${work_dir}/classes" "${script_dir}/EncryptProfilePassword.java"

encrypt_password() {
    printf '%s' "$1" | "${java_bin}/java" -cp "${work_dir}/classes:${common_jar}:${slf4j_jar}" \
        EncryptProfilePassword 2>/dev/null
}

# Distributor ordinal 0 is the author certificate, 1 the distributor, 2 an unused second one.
write_profile() {
    PROFILE="$1" AUTHOR_KEY="$2" AUTHOR_PASSWORD="$3" DISTRIBUTOR_KEY="$4" DISTRIBUTOR_PASSWORD="$5" \
        python3 -I - "${work_dir}/profiles.xml" <<'PY'
import os
import sys
from xml.sax.saxutils import quoteattr

name = quoteattr(os.environ["PROFILE"])
items = [
    (0, os.environ["AUTHOR_KEY"], os.environ["AUTHOR_PASSWORD"]),
    (1, os.environ["DISTRIBUTOR_KEY"], os.environ["DISTRIBUTOR_PASSWORD"]),
    (2, "", ""),
]
lines = [
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>',
    f'<profiles active={name} version="3.1">',
    f"  <profile name={name}>",
]
for ordinal, key, password in items:
    lines.append(
        f'    <profileitem ca="" distributor="{ordinal}" key={quoteattr(key)} '
        f'password={quoteattr(password)} rootca=""/>'
    )
lines += ["  </profile>", "</profiles>", ""]
with open(sys.argv[1], "w", encoding="utf-8") as profiles:
    profiles.write("\n".join(lines))
PY
    chmod 600 "${work_dir}/profiles.xml"
}

profile="auger-public"
signing="public"
password="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
# `tizen certificate` stamps every author certificate with an expiry of 1 January 2027 and then
# rejects it, so issue the same certificate from the SDK's public developer CA with openssl.
developer_ca="${sdk_root}/tools/certificate-generator/certificates/developer"
author_p12="${work_dir}/auger-public.p12"
CA_PASSWORD="$(sed -n 's/^PASSWD_OF_ISSUER_FOR_DEV=//p' "${developer_ca}/conf.ini" | tr -d '[:space:]')"
export CA_PASSWORD
openssl req -new -newkey rsa:2048 -nodes -subj /CN=author \
    -keyout "${work_dir}/author.key" -out "${work_dir}/author.csr" 2>/dev/null
openssl x509 -req -in "${work_dir}/author.csr" -sha512 -days 3650 -set_serial "0x$(openssl rand -hex 8)" \
    -CA "${developer_ca}/tizen-developer-ca.cer" -CAkey "${developer_ca}/tizen-developer-ca-privatekey.pem" \
    -passin env:CA_PASSWORD -out "${work_dir}/author.cer" \
    -extfile <(printf '%s\n' basicConstraints=critical,CA:FALSE keyUsage=digitalSignature extendedKeyUsage=codeSigning)
openssl verify -partial_chain -CAfile "${developer_ca}/tizen-developer-ca.cer" "${work_dir}/author.cer"
# The CLI's Java 8 reads only the older PKCS#12 encryption.
AUTHOR_P12_PASSWORD="${password}" openssl pkcs12 -export -name auger-public -out "${author_p12}" \
    -inkey "${work_dir}/author.key" -in "${work_dir}/author.cer" -certfile "${developer_ca}/tizen-developer-ca.cer" \
    -passout env:AUTHOR_P12_PASSWORD -certpbe PBE-SHA1-3DES -keypbe PBE-SHA1-3DES -macalg sha1
# The SDK's public default distributor certificate and its documented password (no TV DUIDs).
distributor_p12="${sdk_root}/tools/certificate-generator/certificates/distributor/tizen-distributor-signer.p12"
if [[ ! -f "${distributor_p12}" ]]; then
    echo "error: ${distributor_p12} is missing from the SDK." >&2
    exit 1
fi
author_password="$(encrypt_password "${password}")"
distributor_password="$(encrypt_password "tizenpkcs12passfordsigner")"
write_profile "${profile}" "${author_p12}" "${author_password}" "${distributor_p12}" "${distributor_password}"

# `tizen package` reads profiles only from the file named in its CLI configuration.
tizen cli-config "profiles.path=${work_dir}/profiles.xml"

echo "Signing with the ${signing} profile."
if [[ -n "${GITHUB_ENV:-}" ]]; then
    echo "TIZEN_SECURITY_PROFILE=${profile}" >> "${GITHUB_ENV}"
fi
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "signing=${signing}" >> "${GITHUB_OUTPUT}"
fi
