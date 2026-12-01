#!/bin/sh
# Re-check the OAuth refresh-token model.
# Exit 0: every invariant passes.
# Exit 1: an invariant failed.
set -eu
cd "$(dirname "$0")"

if ! command -v mise >/dev/null 2>&1; then
	echo "mise is required. Install TLC 1.7.4 and Temurin 25, then rerun." >&2
	exit 1
fi

tlc_tool='http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar,checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88]@1.7.4'
if ! mise install "${tlc_tool}" "java@temurin-25" >/dev/null 2>&1; then
	mise install "${tlc_tool}" "java@temurin-25"
	exit 1
fi

jar="$(mise where http:tla2tools)/tla2tools.jar"
java="$(mise which java --tool java@temurin-25)"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

run_tlc() {
	config="$1"
	out="$2"
	"${java}" -XX:+UseParallelGC -jar "${jar}" \
		-workers 1 -fp 0 -lncheck final \
		-config "${config}" RefreshToken.tla >"${out}" 2>&1
}

echo "== holding properties =="
set +e
run_tlc RefreshToken.hold.cfg "${work}/hold.out"
hold_status=$?
run_tlc RefreshToken.cfg "${work}/full.out"
full_status=$?
set -e

if [ "${hold_status}" -ne 0 ]; then
	cat "${work}/hold.out"
	echo "A holding property failed. That is a new bug or a model that no longer matches the code." >&2
	exit 1
fi
echo "holding properties passed"

echo "== all properties =="
if [ "${full_status}" -ne 0 ]; then
	cat "${work}/full.out"
	echo "An invariant failed. Replay it against the functions in SKILL.md." >&2
	exit 1
fi

echo "All invariants passed."
exit 0
