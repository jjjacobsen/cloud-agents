#!/bin/bash
# Run via sudo in an Ubuntu 24.04 guest with mise installed
set -euo pipefail

cd /
export MISE_DATA_DIR=/opt/mise
tool=gh@2.108.0
/usr/local/bin/mise install "$tool"
gh_bin=$(/usr/local/bin/mise which --tool="$tool" gh)
install -d -o cloud-runner -g agent -m 2750 /var/lib/cloud-github
install -d /usr/local/libexec
install -m 755 "$gh_bin" /usr/local/libexec/gh
# Read the current installation token only when running the CLI.
cat > /usr/local/bin/gh <<'EOF'
#!/bin/sh
set -eu
if [ -r /var/lib/cloud-github/token ]; then
  GH_TOKEN=$(cat /var/lib/cloud-github/token)
  export GH_TOKEN
fi
exec /usr/local/libexec/gh "$@"
EOF
chmod 755 /usr/local/bin/gh
