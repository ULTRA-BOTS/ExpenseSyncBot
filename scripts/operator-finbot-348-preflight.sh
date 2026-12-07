#!/usr/bin/env bash
# Build a read-only Finbot inspector on clvm; --run sends only code to production.
set -Eeuo pipefail
umask 077
work_dir=$(mktemp -d /tmp/finbot-348-operator.XXXXXX)
chmod 700 "$work_dir"
log_file="$work_dir/run.log"
: > "$log_file"
chmod 600 "$log_file"
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$log_file"; }
finish() {
  local rc=$?
  trap - EXIT
  if (( rc == 0 )); then log "DONE exit=0; log=$log_file"
  else log "FAILED exit=$rc; stage=$stage; log=$log_file"
  fi
  exit "$rc"
}
stage=arguments
trap finish EXIT
log "START Finbot read-only preflight; log=$log_file"
builder=ultra@65.21.40.51
production=root@bananapi-m4
source_dir=/home/ultra/work/sr/finbot-subscriptions-20261204/.worktrees/subscriptions-reviewed-20261206
run=false
expected_commit=
while (( $# )); do
  case "$1" in
    --run) run=true; shift ;;
    --expected-commit) expected_commit="${2:?--expected-commit needs a full SHA}"; shift 2 ;;
    --prepare) shift ;;
    --source-dir) source_dir="${2:?--source-dir needs an absolute path}"; shift 2 ;;
    *) log "Unknown argument; use --prepare or --run [--source-dir /absolute/checkout]"; exit 2 ;;
  esac
done
[[ "$source_dir" =~ ^/[a-zA-Z0-9_./-]+$ ]] || { log "Invalid source path"; exit 2; }
if [[ -n "$expected_commit" && ! "$expected_commit" =~ ^[a-f0-9]{40}$ ]]; then
  log "Invalid expected commit SHA"
  exit 2
fi
if [[ "$run" == true && -z "$expected_commit" ]]; then
  log "--run requires --expected-commit with the reviewed commit SHA"
  exit 2
fi
stage=build
log "STAGE build public code on clvm; no financial files are copied"
ssh -T -o BatchMode=yes -o ConnectTimeout=10 -- "$builder" "bash -s -- '$source_dir' '$run' '$expected_commit'" > "$work_dir/build-payload.json" 2>> "$log_file" <<'BUILD'
set -Eeuo pipefail
umask 077
cd "$1"
if [[ "$2" == true ]]; then
  [[ "$(git rev-parse HEAD)" == "$3" ]] || { printf 'Reviewed source commit mismatch\n' >&2; exit 1; }
  [[ -z "$(git status --porcelain)" ]] || { printf 'Reviewed source checkout is not clean\n' >&2; exit 1; }
fi
export FINBOT_REQUIRE_CLEAN="$2"
test -f scripts/operator-finbot-348-preflight.ts
test -f src/services/bank/subscription-detection.ts
test -d node_modules
finbot_build_dir=$(mktemp -d /tmp/finbot-348-build.XXXXXX)
chmod 700 "$finbot_build_dir"
export FINBOT_BUILD_DIR="$finbot_build_dir"
export FINBOT_SOURCE_DIR="$PWD"
cat > "$finbot_build_dir/build.mjs" <<'JS'
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const root=process.env.FINBOT_SOURCE_DIR;
const outdir=process.env.FINBOT_BUILD_DIR;
const files=["subscription-types.ts","subscription-data.ts","subscription-detection.ts","payment-purpose.ts"];
const implementationHash=()=>{
  const hash=createHash("sha256");
  for(const name of files) {
    hash.update(name);
    hash.update(readFileSync(join(root,"src/services/bank",name)));
  }
  return hash.digest("hex");
};
const git=(args)=>{
  const result=Bun.spawnSync(["git",...args],{cwd:root,stdout:"pipe",stderr:"pipe"});
  if(result.exitCode!==0) throw new Error("Source revision unavailable");
  return result.stdout.toString().trim();
};
const manifest={
  baseHead:git(["rev-parse","HEAD"]),
  baseTree:git(["rev-parse","HEAD^{tree}"]),
  sourceClean:git(["status","--porcelain"])==="",
  implementationSha256:implementationHash()
};
const result=await Bun.build({
  entrypoints:[join(root,"scripts/operator-finbot-348-preflight.ts")],
  outdir,target:"bun",format:"esm",splitting:false,minify:true,
  naming:"preflight.mjs",define:{FINBOT_BUILD_MANIFEST:JSON.stringify(manifest)}
});
if(!result.success || result.outputs.length!==1) throw new Error("Read-only bundle build failed");
if(manifest.implementationSha256!==implementationHash() || manifest.baseHead!==git(["rev-parse","HEAD"]) ||
  (process.env.FINBOT_REQUIRE_CLEAN==="true" && git(["status","--porcelain"])!=="")) {
  throw new Error("Source changed during build; prepare again");
}
const bytes=readFileSync(result.outputs[0].path);
process.stdout.write(JSON.stringify({
  manifest,bundleSha256:createHash("sha256").update(bytes).digest("hex"),
  bundleBase64:bytes.toString("base64")
})+"\n");
JS
bun "$finbot_build_dir/build.mjs"
rm -f "$finbot_build_dir/build.mjs" "$finbot_build_dir/preflight.mjs"
rmdir "$finbot_build_dir"
BUILD
stage=verify_bundle
python3 - "$work_dir" "$run" "$expected_commit" >> "$log_file" <<'PY'
import base64, hashlib, json, os, pathlib, re, sys
directory=pathlib.Path(sys.argv[1])
payload=json.loads((directory/"build-payload.json").read_text())
if sys.argv[2]=="true" and (payload["manifest"]["baseHead"]!=sys.argv[3] or payload["manifest"].get("sourceClean") is not True):
    raise SystemExit("Prepared bundle does not match the reviewed clean commit")
bundle=base64.b64decode(payload["bundleBase64"],validate=True)
if hashlib.sha256(bundle).hexdigest()!=payload["bundleSha256"]:
    raise SystemExit("Bundle digest mismatch")
for key in ("baseHead","baseTree"):
    if not re.fullmatch(r"[a-f0-9]{40}",payload["manifest"][key]):
        raise SystemExit("Invalid source manifest")
if not re.fullmatch(r"[a-f0-9]{64}",payload["manifest"]["implementationSha256"]):
    raise SystemExit("Invalid implementation digest")
(directory/"preflight.mjs").write_bytes(bundle)
os.chmod(directory/"preflight.mjs",0o600)
manifest={"bundleSha256":payload["bundleSha256"],**payload["manifest"]}
(directory/"manifest.json").write_text(json.dumps(manifest,indent=2)+"\n")
os.chmod(directory/"manifest.json",0o600)
print(json.dumps(manifest))
PY
log "STAGE verified public bundle; manifest=$work_dir/manifest.json"
cat "$work_dir/manifest.json" | tee -a "$log_file"
if [[ "$run" != true ]]; then
  log "PREPARED bundle=$work_dir/preflight.mjs; production was not contacted"
  exit 0
fi
stage=readonly_production
log "STAGE run read-only aggregate analysis on production; no migrations or notifications"
ssh -T -o BatchMode=yes -o ConnectTimeout=10 -- "$production" '
set -eu
umask 077
finbot_code_dir=$(mktemp -d /tmp/finbot-348-code.XXXXXX)
chmod 700 "$finbot_code_dir"
trap '\''rm -f "$finbot_code_dir/preflight.mjs"; rmdir "$finbot_code_dir"'\'' EXIT
cat > "$finbot_code_dir/preflight.mjs"
chmod 600 "$finbot_code_dir/preflight.mjs"
nice -n 19 timeout 60s /var/www/.bun/bin/bun "$finbot_code_dir/preflight.mjs" --database /var/www/ExpenseSyncBot/data/expenses.db
' < "$work_dir/preflight.mjs" 2>> "$log_file" | tee -a "$log_file"
log "STAGE aggregate report captured; rollout remains unapproved"
