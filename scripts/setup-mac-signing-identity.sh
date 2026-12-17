#!/usr/bin/env bash
# One-time setup on the Mac that builds releases: a self-signed code-signing
# identity in its own keychain file (not the login keychain), so every release is
# signed by the same certificate. An ad-hoc signature is a different program to
# macOS for each build, which is why the keychain asked for the password after
# every update; a certificate gives the app one identity that outlives builds.
#
# Nothing here needs an Apple account. The certificate is not trusted by macOS
# and does not need to be: the app is downloaded by HitchQuill itself, so it carries
# no quarantine flag, and the keychain only compares the signing identity.
#
# Keep ~/.hitchquill-release/hitchquill-signing.p12 (and its password file) backed up:
# if they are lost the next release has a new identity and everyone sees the
# password prompt once more.
set -euo pipefail

DIR="${HITCHQUILL_SIGNING_DIR:-$HOME/.hitchquill-release}"
NAME="${HITCHQUILL_SIGNING_NAME:-HitchQuill Code Release}"
KEYCHAIN="$DIR/signing.keychain-db"
PASSWORD_FILE="$DIR/keychain-password"
P12="$DIR/hitchquill-signing.p12"

if [[ -f "$KEYCHAIN" && -f "$PASSWORD_FILE" ]] &&
	security find-certificate -c "$NAME" "$KEYCHAIN" >/dev/null 2>&1; then
	echo "Signing identity '$NAME' already exists in $KEYCHAIN; nothing to do."
	exit 0
fi

umask 077
mkdir -p "$DIR"
PASSWORD="$(/usr/bin/openssl rand -hex 24)"
printf '%s' "$PASSWORD" >"$PASSWORD_FILE"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cat >"$WORK/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $NAME
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
EOF
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
	-config "$WORK/openssl.cnf" -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null
/usr/bin/openssl pkcs12 -export -inkey "$WORK/key.pem" -in "$WORK/cert.pem" \
	-name "$NAME" -passout "pass:$PASSWORD" -out "$P12"

rm -f "$KEYCHAIN"
security create-keychain -p "$PASSWORD" "$KEYCHAIN"
# No auto-lock timeout: the release job runs unattended.
security set-keychain-settings "$KEYCHAIN"
security unlock-keychain -p "$PASSWORD" "$KEYCHAIN"
security import "$P12" -k "$KEYCHAIN" -P "$PASSWORD" -T /usr/bin/codesign >/dev/null
# Lets codesign use the key without asking.
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$PASSWORD" "$KEYCHAIN" >/dev/null

security find-certificate -c "$NAME" -p "$KEYCHAIN" >"$DIR/hitchquill-signing.crt"
echo "Created '$NAME' in $KEYCHAIN"
security find-certificate -c "$NAME" -Z "$KEYCHAIN" | grep "SHA-1"
cat <<EOF

One step is left, and it is yours: codesign only uses a certificate macOS trusts
for code signing, and trust is a security setting that asks for your login
password in a system dialog. This trusts this one certificate, for code signing
only, for your user:

  security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$DIR/hitchquill-signing.crt"

EOF
