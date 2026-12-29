set -eu
deploy_sha="${1:?missing-deploy-sha}"
case "$deploy_sha" in
  ''|*[!0-9a-f]*) echo "Invalid deployment SHA" >&2; exit 1 ;;
esac
test "${#deploy_sha}" -eq 40
staging_dir="/tmp/guaro-deploy-${deploy_sha}"
bundle_name="guaro-images-${deploy_sha}.tar.gz"
bundle_file="${staging_dir}/${bundle_name}"
digest_file="${bundle_file}.sha256"
backup_tmp=""
rollback_armed=false
services_switched=false
previous_checkout=""
previous_backend_image=""
previous_frontend_image=""
previous_promo_image=""
previous_promo_container=""
backend_rollback_tag='guaro-backend:rollback-previous'
frontend_rollback_tag='guaro-frontend:rollback-previous'
promo_rollback_tag='guaro-promo-manager:rollback-previous'
aux_services_started=false
promo_only=false
promo_assets_switched=false
paused_queues=""
forwarding_paused=false
caddy_config='/root/grocerytools/grocerytools/Caddyfile'
caddy_backup=''
caddy_on_standby=false
caddy_reload_attempted=false
standby_backend_started=false
standby_frontend_started=false
primary_drain_started_at=""

cleanup_artifacts() {
  if [ -n "$backup_tmp" ]; then
    rm -f -- "$backup_tmp"
  fi
  rm -f -- "$bundle_file" "$digest_file"
  rmdir -- "$staging_dir" 2>/dev/null || true
}

# Check the exact upstream from the proxy. Compose exec can reach a
# different container while the previous version is still serving traffic.
wait_for_backend() {
  local attempts="${1:-24}" attempt consecutive=0
  for attempt in $(seq 1 "$attempts"); do
    if docker exec grocerytools-caddy-1 wget -T 5 -S -O /dev/null \
        http://guaro-backend-1:3000/auth/me 2>&1 | grep -Eq '^[[:space:]]+HTTP/[^ ]+ 401 '; then
      consecutive=$((consecutive + 1))
      if [ "$consecutive" -ge 2 ]; then return 0; fi
    else
      consecutive=0
    fi
    sleep 5
  done
  return 1
}

wait_for_frontend() {
  local attempts="${1:-24}" attempt
  for attempt in $(seq 1 "$attempts"); do
    if docker exec grocerytools-caddy-1 wget -q -T 5 -O /dev/null http://guaro-frontend-1/; then
      return 0
    fi
    sleep 5
  done
  return 1
}

check_public_routes() {
  local workspace='https://workspace.didi-shop.com' prefix status entry asset
  local -a edge=(--silent --show-error --resolve workspace.didi-shop.com:443:127.0.0.1 --max-time 10)
  for prefix in tequila guaro; do
    status="$(curl "${edge[@]}" --output /dev/null --write-out '%{http_code}' "$workspace/$prefix/api/auth/me")" || return 1
    if [ "$status" != 401 ]; then
      echo "Unexpected HTTP $status on /$prefix/api/auth/me" >&2
      return 1
    fi
  done
  entry=$(curl "${edge[@]}" --fail "$workspace/tequila/") || return 1
  asset=$(printf '%s' "$entry" | grep -oE 'src="/tequila/assets/[A-Za-z0-9_.-]+\.js"' | head -1 | cut -d'"' -f2)
  test -n "$asset" || return 1
  curl "${edge[@]}" --fail --head "$workspace$asset" > /dev/null
}

wait_for_public_routes() {
  local attempt
  for attempt in 1 2 3 4 5; do
    if check_public_routes; then return 0; fi
    sleep 2
  done
  return 1
}

# Only these files are served by the existing Nginx container. Never restart
# the order backend or its proxy just to replace the embedded Promo Manager.
is_promo_release() {
  local changes="$1"
  test -n "$changes" || return 1
  if printf '%s\n' "$changes" | grep -Evq '^(promo-manager/|frontend/public/promo-manager/(app\.js|styles\.css|extra\.css|index\.html)$|ops/deploy-production\.sh$|\.github/workflows/deploy\.yml$)'; then
    return 1
  fi
  printf '%s\n' "$changes" | grep -Eq '^(promo-manager/|frontend/public/promo-manager/|\.github/workflows/deploy\.yml$)'
}

publish_promo_assets() (
  set -o pipefail
  local revision="$1" file expected actual
  local -a files=(styles.css extra.css app.js index.html)
  git -c core.autocrlf=false archive --format=tar "$revision:frontend/public/promo-manager" "${files[@]}" |
    docker exec -i "$previous_frontend_container" sh -eu -c '
      cd /usr/share/nginx/html/promo-manager
      stage=$(mktemp -d .release.XXXXXX)
      cleanup() {
        rm -f "$stage/styles.css" "$stage/extra.css" "$stage/app.js" "$stage/index.html"
        rmdir "$stage"
      }
      trap cleanup EXIT
      tar -xf - -C "$stage"
      for file do
        test ! -L "$stage/$file" && test -s "$stage/$file" || exit 1
        chmod 0644 "$stage/$file"
      done
      for file do mv -f "$stage/$file" "$file"; done
    ' sh "${files[@]}" || return 1
  for file in "${files[@]}"; do
    expected=$(git show "$revision:frontend/public/promo-manager/$file" | sha256sum) || return 1
    actual=$(curl -fsS --max-time 10 --resolve workspace.didi-shop.com:443:127.0.0.1 \
      "https://workspace.didi-shop.com/tequila/promo-manager/$file" | sha256sum) || return 1
    test "$actual" = "$expected" || return 1
  done
)

wait_for_promo() {
  attempts="${1:-24}"
  for attempt in $(seq 1 "$attempts"); do
    if docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T promo-manager \
      node -e "Promise.all([fetch('http://127.0.0.1:5373/api/health', { signal: AbortSignal.timeout(5000) }), fetch('http://127.0.0.1:5373/api/config', { signal: AbortSignal.timeout(30000) })]).then(async ([health, config]) => { const data = await config.json(); process.exit(health.ok && config.ok && Array.isArray(data.stores) && data.stores.length > 0 ? 0 : 1); }).catch(() => process.exit(1))"; then
      return 0
    fi
    sleep 5
  done
  return 1
}

wait_for_neto_worker() {
  attempts="${1:-24}"
  for attempt in $(seq 1 "$attempts"); do
    container="$(docker compose -f docker-compose.prod.yml --env-file .env.prod ps -q neto-worker)"
    if [ -n "$container" ] && [ "$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container")" = "healthy" ]; then
      return 0
    fi
    sleep 5
  done
  return 1
}

start_standby_routes() {
  test -f "$caddy_config"
  test -z "$(docker ps -a --filter name='^/guaro-backend-standby$' --format '{{.Names}}')"
  test -z "$(docker ps -a --filter name='^/guaro-frontend-standby$' --format '{{.Names}}')"
  test "$(grep -o 'guaro-backend-1:3000' "$caddy_config" | wc -l)" -ge 1
  test "$(grep -o 'guaro-frontend-1:80' "$caddy_config" | wc -l)" -ge 1

  # The standby uses the previous image, which may not understand new role flags.
  # Patch only this disposable process before Nest starts. Queue producers remain
  # active; the primary consumes forwarding jobs. Order confirmation is HTTP-direct.
  # Do not let standby workers claim jobs that primary startup recovery could reset.
  standby_bootstrap="$(cat <<'STANDBY_NODE'
require("reflect-metadata");
const fs = require("fs");
function skipHook(modulePath, exportName, hook = "onModuleInit", optional = false) {
  if (optional && !fs.existsSync(modulePath + ".js")) return;
  const Type = require(modulePath)[exportName];
  if (!Type || typeof Type.prototype[hook] !== "function") {
    throw new Error("Unsafe standby: missing startup hook " + exportName + "." + hook);
  }
  Type.prototype[hook] = async function () {};
}
skipHook("@nestjs/bullmq/dist/bull.registrar", "BullRegistrar");
for (const [file, name] of [
  ["file-integrations/file-integration.scheduler", "FileIntegrationScheduler"],
  ["file-integrations/didi-store-binding-executions.service", "DidiStoreBindingExecutionsService"],
  ["file-integrations/massive-rtbo.service", "MassiveRtboService"],
  ["file-integrations/menu-copy.service", "MenuCopyService"],
  ["file-integrations/offer-menu-upload.scheduler", "OfferMenuUploadScheduler"],
  ["file-integrations/targeted-menu.scheduler", "TargetedMenuScheduler"],
  ["file-integrations/upc-activity-price.scheduler", "UpcActivityPriceScheduler"],
  ["integrations/auto-fetch.service", "AutoFetchService"],
  ["integrations/auto-open-recovery.service", "AutoOpenRecoveryService"],
  ["application-shop-inventory/application-shop-inventory.service", "ApplicationShopInventoryService"],
  ["didi-order-webhooks/didi-order-forwarding.service", "DidiOrderForwardingService"],
]) skipHook("./dist/" + file, name);
skipHook("./dist/task-types/task-type-release-activation.service", "TaskTypeReleaseActivationService", "onApplicationBootstrap", true);
// This processor is introduced by this release; older images do not contain it.
skipHook("./dist/file-integrations/menu-reupload.processor", "MenuReuploadProcessor", "onModuleInit", true);
if (process.env.GUARO_STANDBY_PREFLIGHT === "true") {
  console.log("Standby startup guards verified; application was not started");
} else {
  require("./dist/main");
}
STANDBY_NODE
)"
  docker compose -f docker-compose.prod.yml --env-file .env.prod run -d \
    --no-deps --name guaro-backend-standby \
    -e SCHEDULED_JOBS_ENABLED=false -e TASK_DEADLINES_ENABLED=false \
    -e FILE_INTEGRATIONS_RECOVERY_ENABLED=false backend node -e "$standby_bootstrap"
  standby_backend_started=true
  for attempt in $(seq 1 24); do
    if docker exec guaro-backend-standby node -e \
      "fetch('http://127.0.0.1:3000/auth/me', { signal: AbortSignal.timeout(5000) }).then(r => process.exit(r.status === 401 ? 0 : 1)).catch(() => process.exit(1))"; then
      break
    fi
    test "$attempt" -lt 24
    sleep 5
  done

  docker compose -f docker-compose.prod.yml --env-file .env.prod run -d \
    --no-deps --name guaro-frontend-standby frontend
  standby_frontend_started=true
  for attempt in $(seq 1 24); do
    if docker exec grocerytools-caddy-1 wget -q -T 5 -O /dev/null \
      http://guaro-frontend-standby/; then
      break
    fi
    test "$attempt" -lt 24
    sleep 5
  done

  caddy_backup="$(mktemp /tmp/guaro-caddy-${deploy_sha}.XXXXXX)"
  cp -p -- "$caddy_config" "$caddy_backup"
  caddy_next="$(mktemp /tmp/guaro-caddy-next-${deploy_sha}.XXXXXX)"
  sed -e 's/guaro-backend-1:3000/guaro-backend-standby:3000/g' \
      -e 's/guaro-frontend-1:80/guaro-frontend-standby:80/g' \
      "$caddy_backup" > "$caddy_next"
  cp -- "$caddy_next" "$caddy_config"
  rm -f -- "$caddy_next"
  docker exec grocerytools-caddy-1 caddy validate --config /etc/caddy/Caddyfile
  caddy_reload_attempted=true
  docker exec grocerytools-caddy-1 caddy reload --config /etc/caddy/Caddyfile
  caddy_on_standby=true
  primary_drain_started_at="$(date +%s)"
  wait_for_public_routes
  echo 'Guaro traffic is on healthy standby containers during the service switch'
}

drain_primary_acceptance() {
  test "$caddy_on_standby" = "true"
  test -n "$primary_drain_started_at"
  # The acceptance deadline is 190 seconds. Allow 30 additional seconds for
  # persistence, overlapping this wait with image loading/migrations when possible.
  elapsed="$(( $(date +%s) - primary_drain_started_at ))"
  if [ "$elapsed" -lt 0 ]; then elapsed=0; fi
  if [ "$elapsed" -lt 220 ]; then
    remaining="$((220 - elapsed))"
    echo "Draining primary in-flight order acceptance for $remaining seconds; standby receives new orders"
    sleep "$remaining"
  fi
}

restore_primary_routes() {
  if [ -z "$caddy_backup" ]; then
    return 0
  fi
  if [ "${1:-}" = tequila ]; then
    caddy_next="$(mktemp /tmp/tequila-routes.XXXXXX)"
    if ! python3 ops/tequila-routes.py "$caddy_backup" > "$caddy_next" || ! docker exec -i grocerytools-caddy-1 caddy validate --config /dev/stdin --adapter caddyfile < "$caddy_next"; then
      rm -f -- "$caddy_next"
      return 1
    fi
    cp -- "$caddy_next" "$caddy_config"
    rm -f -- "$caddy_next"
  else
    cp -- "$caddy_backup" "$caddy_config"
  fi
  docker exec grocerytools-caddy-1 caddy validate --config /etc/caddy/Caddyfile
  docker exec grocerytools-caddy-1 caddy reload --config /etc/caddy/Caddyfile
  caddy_on_standby=false
  return 0
}

stop_standby() {
  if [ "$standby_frontend_started" = "true" ]; then
    docker stop -t 30 guaro-frontend-standby >/dev/null
    docker rm guaro-frontend-standby >/dev/null
    standby_frontend_started=false
  fi
  if [ "$standby_backend_started" = "true" ]; then
    docker stop -t 240 guaro-backend-standby >/dev/null
    docker rm guaro-backend-standby >/dev/null
    standby_backend_started=false
  fi
  if [ -n "$caddy_backup" ]; then
    rm -f -- "$caddy_backup"
    caddy_backup=''
  fi
}

resume_background_queues() {
  if [ -z "$paused_queues" ]; then
    return 0
  fi
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T \
    -e "GUARO_QUEUES=$paused_queues" backend node -e '
      const { Queue } = require("bullmq");
      (async () => {
        for (const name of process.env.GUARO_QUEUES.split(" ").filter(Boolean)) {
          const queue = new Queue(name, { connection: { host: "guaro-redis", port: 6379 } });
          try { await queue.resume(); console.log(name, "resumed"); }
          finally { await queue.close(); }
        }
      })().catch(error => { console.error(error); process.exit(1); });'
  paused_queues=""
}

# Only when updating the SFTP worker, drain the active files while the primary
# still serves all traffic. Keep the scheduler on and queued work in Redis.
drain_sftp() {
  local initial
  initial="$(docker exec guaro-backend-1 node -e '
    const {Queue} = require("bullmq");
    const q = new Queue("sftp-api", {connection:{host:"guaro-redis",port:6379}});
    q.isPaused().then(p=>console.log(p?"paused":"running")).finally(()=>q.close());')" || return 1
  if [ "$initial" = running ]; then paused_queues="sftp-api"; else test "$initial" = paused || return 1; fi
  docker exec guaro-backend-1 node -e '
    const {Queue} = require("bullmq");
    const q = new Queue("sftp-api", {connection:{host:"guaro-redis",port:6379}});
    (async () => {
      try {
        await q.pause();
        for (let i=0; i<210; i++) {
          const count = await q.getActiveCount();
          if (!count) { console.log("SFTP worker drained"); return; }
          if (i%6 === 0) console.log("Waiting for active SFTP jobs:",count);
          await new Promise(resolve=>setTimeout(resolve,10000));
        }
        throw new Error("SFTP jobs still active; primary left running");
      } finally { await q.close(); }
    })().catch(e=>{ console.error(e.message); process.exit(1); });'
}

# Keep HTTP acceptance live on standby. Let external deliveries finish before
# replacing their worker. New copies accumulate in Redis only during handover.
drain_forwarding() {
  local state
  state="$(docker exec guaro-backend-1 node -e '
    const { Queue } = require("bullmq");
    const q = new Queue("didi-order-forwarding", {connection: {host:"guaro-redis",port:6379}});
    (async () => {
      try {
        if (await q.isPaused()) { console.log("already"); return; }
        await q.pause();
        try {
          for (let i=0; i<50; i++) {
            if (!(await q.getActiveCount())) { console.log("drained"); return; }
            await new Promise(resolve=>setTimeout(resolve, 250));
          }
          throw new Error("Forwarding is still active; leave primary running");
        } catch (e) { await q.resume(); throw e; }
      } finally { await q.close(); }
    })().catch(e=>{ console.error(e.message); process.exit(1); });')" || return 1
  case "$state" in
    drained) forwarding_paused=true ;;
    already) return 0 ;;
    *) return 1 ;;
  esac
}

resume_forwarding() {
  if [ "$forwarding_paused" = true ]; then
    docker exec guaro-backend-standby node -e '
      const { Queue } = require("bullmq");
      const q = new Queue("didi-order-forwarding", {connection:{host:"guaro-redis",port:6379}});
      q.resume().finally(()=>q.close()).catch(e=>{console.error(e.message); process.exit(1);});' || return 1
    forwarding_paused=false
  fi
}

protect_rollback() {
  if [ "$caddy_on_standby" = true ]; then return 0; fi
  test "$standby_backend_started" = true && test "$standby_frontend_started" = true || return 1
  docker exec grocerytools-caddy-1 wget -T 5 -S -O /dev/null http://guaro-backend-standby:3000/auth/me 2>&1 \
    | grep -Eq '^[[:space:]]+HTTP/[^ ]+ 401 ' || return 1
  local next
  next="$(mktemp /tmp/tequila-rollback.XXXXXX)" || return 1
  sed -e 's/guaro-backend-1:3000/guaro-backend-standby:3000/g' \
      -e 's/guaro-frontend-1:80/guaro-frontend-standby:80/g' "$caddy_backup" > "$next" || return 1
  docker exec -i grocerytools-caddy-1 caddy validate --config /dev/stdin --adapter caddyfile < "$next" || return 1
  cp -- "$next" "$caddy_config" || return 1
  rm -f -- "$next"
  docker exec grocerytools-caddy-1 caddy reload --config /etc/caddy/Caddyfile || return 1
  caddy_on_standby=true
  primary_drain_started_at="$(date +%s)"
  wait_for_public_routes || return 1
  drain_primary_acceptance || return 1
  if [ "$forwarding_paused" = false ]; then drain_forwarding || return 1; fi
}

rollback_deployment() {
  rollback_failed=0
  echo "Deployment failed; restoring the previous checkout and service images" >&2

  if [ "$promo_assets_switched" = "true" ]; then
    publish_promo_assets "$previous_checkout" || rollback_failed=1
  fi

  if [ "$aux_services_started" = "true" ]; then
    if [ "$promo_only" = "true" ]; then
      docker compose -f docker-compose.prod.yml --env-file .env.prod stop promo-manager || rollback_failed=1
      docker compose -f docker-compose.prod.yml --env-file .env.prod rm -f promo-manager || rollback_failed=1
    else
      docker compose -f docker-compose.prod.yml --env-file .env.prod stop promo-manager neto-worker || rollback_failed=1
      docker compose -f docker-compose.prod.yml --env-file .env.prod rm -f promo-manager neto-worker || rollback_failed=1
    fi
  fi

  if ! docker tag "$previous_backend_image" guaro-backend:latest; then
    echo "Rollback error: could not restore backend latest tag" >&2
    rollback_failed=1
  fi
  if ! docker tag "$previous_frontend_image" guaro-frontend:latest; then
    echo "Rollback error: could not restore frontend latest tag" >&2
    rollback_failed=1
  fi
  if [ -n "$previous_promo_image" ]; then
    if ! docker tag "$previous_promo_image" guaro-promo-manager:latest; then
      echo "Rollback error: could not restore promo-manager latest tag" >&2
      rollback_failed=1
    fi
  fi
  if [ "$(docker image inspect guaro-backend:latest --format '{{.Id}}' 2>/dev/null)" != "$previous_backend_image" ]; then
    echo "Rollback error: backend latest tag does not match the previous image" >&2
    rollback_failed=1
  fi
  if [ "$(docker image inspect guaro-frontend:latest --format '{{.Id}}' 2>/dev/null)" != "$previous_frontend_image" ]; then
    echo "Rollback error: frontend latest tag does not match the previous image" >&2
    rollback_failed=1
  fi
  if ! git checkout --detach "$previous_checkout"; then
    echo "Rollback error: could not restore checkout ${previous_checkout}" >&2
    rollback_failed=1
  elif [ "$(git rev-parse HEAD 2>/dev/null)" != "$previous_checkout" ]; then
    echo "Rollback error: restored checkout does not match ${previous_checkout}" >&2
    rollback_failed=1
  fi

  if [ "$services_switched" = "true" ]; then
    protect_rollback || { echo 'Rollback stopped to keep order receivers online' >&2; return 1; }
    if ! docker compose -f docker-compose.prod.yml --env-file .env.prod up -d \
      --no-build --no-deps --force-recreate backend frontend; then
      echo "Rollback error: could not recreate the previous services" >&2
      rollback_failed=1
    else
      if ! wait_for_backend 24; then
        echo "Rollback error: previous backend did not become ready" >&2
        docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail=120 backend >&2
        rollback_failed=1
      fi
      if ! wait_for_frontend 24; then
        echo "Rollback error: previous frontend did not become ready" >&2
        docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail=120 frontend >&2
        rollback_failed=1
      fi
    fi
  fi

  if [ "$aux_services_started" = "true" ] && [ -n "$previous_promo_container" ]; then
    if [ "$promo_only" = "true" ]; then
      aux_restore_services="promo-manager"
    else
      aux_restore_services="promo-manager neto-worker"
    fi
    if ! docker compose -f docker-compose.prod.yml --env-file .env.prod up -d --no-build --no-deps $aux_restore_services; then
      echo "Rollback error: could not recreate the previous auxiliary services" >&2
      rollback_failed=1
    fi
  fi

  resume_background_queues || rollback_failed=1

  if [ "$rollback_failed" -eq 0 ]; then
    echo "Rollback completed successfully" >&2
  else
    echo "CRITICAL: automatic rollback was incomplete; manual intervention is required" >&2
  fi
  return "$rollback_failed"
}

on_exit() {
  original_status=$?
  trap - EXIT
  set +e
  rollback_failed=0
  if [ "$original_status" -ne 0 ] && [ "$rollback_armed" = "true" ]; then
    rollback_deployment || rollback_failed=1
  fi
  resume_forwarding || rollback_failed=1
  if [ "$rollback_failed" -eq 0 ] && [ -n "$caddy_backup" ]; then
    if restore_primary_routes; then
      if [ "$caddy_reload_attempted" = "true" ]; then
        sleep 220
      fi
      stop_standby || true
    else
      echo 'CRITICAL: standby routes could not be restored; standby containers remain online' >&2
    fi
  elif [ "$rollback_failed" -eq 0 ]; then
    stop_standby || true
  fi
  resume_background_queues || true
  cleanup_artifacts
  exit "$original_status"
}
trap on_exit EXIT

test -d "$staging_dir"
test ! -L "$staging_dir"
test -f "$bundle_file"
test ! -L "$bundle_file"
test -f "$digest_file"
test ! -L "$digest_file"
test "$(find "$staging_dir" -mindepth 1 -maxdepth 1 | wc -l)" -eq 2
(
  cd "$staging_dir"
  sha256sum -c "${bundle_name}.sha256"
)
gzip -t "$bundle_file"

exec 9>/tmp/guaro-production-deploy.lock
flock -w 300 9
app_dir=""
for candidate in /opt/guaro /root/Guaro /root/guaro /root/Guaro-1 /home/ubuntu/Guaro /home/ubuntu/guaro; do
  if [ -d "$candidate/.git" ] && [ -f "$candidate/docker-compose.prod.yml" ]; then
    app_dir="$candidate"
    break
  fi
done
if [ -z "$app_dir" ]; then
  compose_file="$(find /opt /root /home -maxdepth 5 -type f -name docker-compose.prod.yml -print -quit 2>/dev/null || true)"
  app_dir="${compose_file%/docker-compose.prod.yml}"
fi
test -n "$app_dir"
test -d "$app_dir/.git"
cd "$app_dir"

export COMPOSE_PROJECT_NAME=guaro
compose_images="$(docker compose -f docker-compose.prod.yml --env-file .env.prod config --images)"
printf '%s\n' "$compose_images" | grep -Fxq 'guaro-backend'
printf '%s\n' "$compose_images" | grep -Fxq 'guaro-frontend'

test -z "$(git status --porcelain --untracked-files=no)"
git fetch --prune origin main
git cat-file -e "${deploy_sha}^{commit}"
current_main_sha="$(git rev-parse FETCH_HEAD)"
if [ "$current_main_sha" != "$deploy_sha" ]; then
  echo "Refusing stale deployment: tested ${deploy_sha}, current main ${current_main_sha}" >&2
  exit 1
fi

# The queue and hours release keeps the existing schema. Limit this one-time
# no-dump authorization to its exact base commit and complete Prisma tree.
# Any later rollout or changed migration uses the usual backup policy.
queue_hours_rollout=false
if [ "$(git rev-parse HEAD)" = '21073c7cc10df55fe075af826f60a3005314eafa' ] &&
   [ "$(git rev-parse "$deploy_sha^1")" = "$(git rev-parse HEAD)" ] &&
   [ "$(git rev-parse "$deploy_sha:prisma")" = 'e7ebe5fc87e69e879e6a5c82fab264ae4fb5037a' ]; then
  queue_hours_rollout=true
fi

disk_used_percent="$(df -P "$app_dir" | awk 'NR == 2 { gsub("%", "", $5); print $5 }')"
available_bytes="$(df -PB1 "$app_dir" | awk 'NR == 2 { print $4 }')"
if [ "${disk_used_percent:-0}" -ge 80 ] && { [ "$queue_hours_rollout" != true ] || [ "$available_bytes" -lt 4294967296 ]; }; then
  echo "Disk usage is ${disk_used_percent}%; pruning unused Docker artifacts before deployment"
  docker builder prune -af
  docker image prune -af
fi
# A rollback restores the app, but Prisma leaves completed migrations in place.
# Reuse a recent backup only for added migrations verified against the live DB.
migrations_already_applied() {
  local path name checksum result dump found=false
  git diff --quiet HEAD "$deploy_sha" -- prisma/deploy || return 1
  git diff --quiet --no-renames --diff-filter=a HEAD "$deploy_sha" -- prisma/migrations || return 1
  while IFS= read -r path; do
    if [ "$path" = prisma/schema.prisma ]; then continue; fi
    [[ "$path" =~ ^prisma/migrations/([a-zA-Z0-9_]+)/migration\.sql$ ]] || return 1
    name="${BASH_REMATCH[1]}"
    checksum="$(git show "$deploy_sha:$path" | sha256sum | cut -d' ' -f1)" || return 1
    result="$(docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
      sh -c 'psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<SQL
SELECT checksum FROM _prisma_migrations
WHERE migration_name = '$name' AND finished_at IS NOT NULL AND rolled_back_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL);
SQL
)" || return 1
    test "$result" = "$checksum" || return 1
    found=true
  done <<< "$schema_changes"
  [ "$found" = true ] || return 1
  dump="$(find backups -maxdepth 1 -type f -name 'pre-deploy-*.dump' -mmin -1440 -size +0c -print | sort -r | head -1)"
  test -n "$dump" || return 1
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db pg_restore -l < "$dump" >/dev/null
}

schema_changes="$(git diff --name-only HEAD "$deploy_sha" -- prisma/schema.prisma prisma/migrations prisma/deploy)"
if [ "$queue_hours_rollout" = true ]; then
  test -z "$schema_changes" || { echo "Unexpected schema change" >&2; exit 1; }
  echo "Queue and hours rollout: skipping PostgreSQL dump for this release only. Existing backups retained."
fi
if [ -n "$schema_changes" ] && migrations_already_applied; then
  echo "Applied migration checksums and recent backup verified; no pending schema change"
  schema_changes=""
fi
if [ -n "$schema_changes" ]; then
  umask 077
  mkdir -p backups
  find backups -maxdepth 1 -type f -name 'pre-deploy-*.dump' -printf '%T@ %p\n' \
    | sort -nr \
    | tail -n +5 \
    | cut -d' ' -f2- \
    | xargs -r rm -f --
  backup_stamp="$(date +%Y%m%d-%H%M%S)"
  backup_file="backups/pre-deploy-${backup_stamp}.dump"
  backup_tmp="backups/.pre-deploy-${backup_stamp}.dump.tmp"
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
    sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" -Fc --exclude-table-data=public.cck_webhook_attempt' > "$backup_tmp"
  test -s "$backup_tmp"
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
    pg_restore -l < "$backup_tmp" >/dev/null
  mv -- "$backup_tmp" "$backup_file"
  backup_tmp=""
  find backups -maxdepth 1 -type f -name 'pre-deploy-*.dump' -printf '%T@ %p\n' \
    | sort -nr \
    | tail -n +6 \
    | cut -d' ' -f2- \
    | xargs -r rm -f --
else
  echo "No Prisma schema or migration changes; retaining the existing backup"
fi
wait_for_public_routes
previous_checkout="$(git rev-parse HEAD)"
git cat-file -e "${previous_checkout}^{commit}"
release_changes="$(git diff --no-renames --name-only "$previous_checkout" "$deploy_sha")"
if is_promo_release "$release_changes"; then
  promo_only=true
  echo "Promo Manager only. Keeping order services and the frontend proxy running."
fi
previous_backend_container="$(docker compose -f docker-compose.prod.yml --env-file .env.prod ps -q backend)"
previous_frontend_container="$(docker compose -f docker-compose.prod.yml --env-file .env.prod ps -q frontend)"
test -n "$previous_backend_container"
test -n "$previous_frontend_container"
test "$(docker inspect --format '{{.State.Running}}' "$previous_backend_container")" = "true"
test "$(docker inspect --format '{{.State.Running}}' "$previous_frontend_container")" = "true"
previous_backend_image="$(docker inspect --format '{{.Image}}' "$previous_backend_container")"
previous_frontend_image="$(docker inspect --format '{{.Image}}' "$previous_frontend_container")"
previous_promo_container="$(docker compose -f docker-compose.prod.yml --env-file .env.prod ps -q promo-manager 2>/dev/null || true)"
if [ -n "$previous_promo_container" ]; then
  previous_promo_image="$(docker inspect --format '{{.Image}}' "$previous_promo_container")"
  docker image inspect "$previous_promo_image" >/dev/null
  docker tag "$previous_promo_image" "$promo_rollback_tag"
fi
docker image inspect "$previous_backend_image" >/dev/null
docker image inspect "$previous_frontend_image" >/dev/null
docker tag "$previous_backend_image" "$backend_rollback_tag"
docker tag "$previous_frontend_image" "$frontend_rollback_tag"
rollback_armed=true

if [ "$promo_only" != "true" ]; then
  if printf '%s\n' "$release_changes" | grep -q '^backend/src/sftp-api/'; then drain_sftp; fi
  start_standby_routes
fi

git checkout --detach "$deploy_sha"
test "$(git rev-parse HEAD)" = "$deploy_sha"
compose_images="$(docker compose -f docker-compose.prod.yml --env-file .env.prod config --images)"
printf '%s\n' "$compose_images" | grep -Fxq 'guaro-backend'
printf '%s\n' "$compose_images" | grep -Fxq 'guaro-frontend'
printf '%s\n' "$compose_images" | grep -Fxq 'guaro-promo-manager:latest'

gzip -dc "$bundle_file" | docker load
test "$(docker image inspect guaro-backend:latest --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}')" = "$deploy_sha"
test "$(docker image inspect guaro-frontend:latest --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}')" = "$deploy_sha"
test "$(docker image inspect guaro-promo-manager:latest --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}')" = "$deploy_sha"

if [ "$promo_only" = "true" ]; then
  aux_services_started=true
  docker compose -f docker-compose.prod.yml --env-file .env.prod up -d \
    --no-build --no-deps promo-manager
  if ! wait_for_promo 24; then
    docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail=120 promo-manager
    exit 1
  fi
  if ! git diff --quiet "$previous_checkout" "$deploy_sha" -- frontend/public/promo-manager; then
    promo_assets_switched=true
    publish_promo_assets "$deploy_sha"
    echo "Promo Manager assets verified on the public route"
  fi
  wait_for_public_routes
  test "$(docker compose -f docker-compose.prod.yml --env-file .env.prod ps -q backend)" = "$previous_backend_container"
  test "$(docker compose -f docker-compose.prod.yml --env-file .env.prod ps -q frontend)" = "$previous_frontend_container"
  rollback_armed=false
  docker compose -f docker-compose.prod.yml --env-file .env.prod ps
  exit 0
fi

failed_filter_migration="$(
  printf '%s\n' \
    "SELECT count(*) FROM \"_prisma_migrations\" WHERE migration_name = '20261015005000_didi_order_webhook_filter_indexes' AND finished_at IS NULL AND rolled_back_at IS NULL;" \
    | docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
        sh -c 'psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
)"
if [ "$failed_filter_migration" -gt 0 ]; then
  docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm --no-deps backend \
    npx prisma migrate resolve --rolled-back 20261015005000_didi_order_webhook_filter_indexes \
      --schema=./prisma/schema.prisma
fi
# Even ALTER TABLE ADD COLUMN IF NOT EXISTS locks active order tables. Pre-apply
# the expansion only on its first deployment, before creating the online indexes.
financials_path='prisma/migrations/20261016020000_didi_order_webhook_financials/migration.sql'
financials_checksum="$(sha256sum "$financials_path")"
financials_checksum="${financials_checksum%% *}"
financials_state="$(docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
  sh -c 'psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' <<'SQL'
SELECT CASE WHEN count(*) = 0 THEN 'pending'
            WHEN count(*) = 1 AND count(finished_at) = 1 THEN max(checksum)
            ELSE 'invalid' END
FROM _prisma_migrations
WHERE migration_name = '20261016020000_didi_order_webhook_financials' AND rolled_back_at IS NULL;
SQL
)"
case "$financials_state" in
  "$financials_checksum")
    echo "Verified applied webhook financials migration. Skipping duplicate table locks." ;;
  pending)
    docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
      sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
      < "$financials_path" ;;
  *)
    echo "Cannot verify webhook financials migration. Aborting before modifying order tables." >&2
    exit 1 ;;
esac
docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T \
  -e PGOPTIONS='-c max_parallel_maintenance_workers=0' guaro-db \
  sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  < prisma/deploy/didi_order_webhook_indexes_online.sql
payload_resolution_ready="$(
  printf '%s\n' \
    "SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.didi_order_webhook_event') AND attname = 'shop_resolution_source' AND NOT attisdropped) THEN 1 ELSE 0 END;" \
    | docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
        sh -c 'psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
)"
if [ "$payload_resolution_ready" -eq 1 ]; then
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T guaro-db \
    sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
    < prisma/migrations/20261016023000_didi_order_webhook_payload_resolution_check/migration.sql
fi
docker compose -f docker-compose.prod.yml --env-file .env.prod run --rm --no-deps backend \
  npx prisma migrate deploy --schema=./prisma/schema.prisma
docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T \
  -e PGOPTIONS='-c max_parallel_maintenance_workers=0' guaro-db \
  sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' \
  < prisma/deploy/task_sla_indexes_online.sql
aux_services_started=true
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d \
  --no-build --no-deps promo-manager neto-worker
if ! wait_for_promo 24; then
  docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail=120 promo-manager
  exit 1
fi
if ! wait_for_neto_worker 24; then
  docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail=120 neto-worker
  exit 1
fi
other_queues="$(docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T backend node -e '
  const { Queue } = require("bullmq");
  const names = ["auto-fetch", "auto-turn-off-MX", "auto-turn-off-CO", "auto-turn-off-CR", "auto-turn-off-shop"];
  (async () => {
    const running = [];
    for (const name of names) {
      const queue = new Queue(name, { connection: { host: "guaro-redis", port: 6379 } });
      try { if (!(await queue.isPaused())) running.push(name); }
      finally { await queue.close(); }
    }
    console.log(running.join(" "));
  })().catch(error => { console.error(error); process.exit(1); });')"
if [ -n "$other_queues" ]; then
  paused_queues="${paused_queues:+$paused_queues }$other_queues"
  docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T \
    -e "GUARO_QUEUES=$other_queues" backend node -e '
      const { Queue } = require("bullmq");
      (async () => {
        for (const name of process.env.GUARO_QUEUES.split(" ").filter(Boolean)) {
          const queue = new Queue(name, { connection: { host: "guaro-redis", port: 6379 } });
          try { await queue.pause(); console.log(name, "paused"); }
          finally { await queue.close(); }
        }
      })().catch(error => { console.error(error); process.exit(1); });'
fi
drain_primary_acceptance
drain_forwarding
services_switched=true
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d \
  --no-build --no-deps backend frontend
if ! wait_for_backend 24; then
  docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail=120 backend
  exit 1
fi
if ! wait_for_frontend 24; then
  docker compose -f docker-compose.prod.yml --env-file .env.prod logs --tail=120 frontend
  exit 1
fi

resume_forwarding
restore_primary_routes tequila
# Confirm both public API prefixes and the new frontend asset through the production edge.
workspace='https://workspace.didi-shop.com'
edge=(--silent --show-error --resolve workspace.didi-shop.com:443:127.0.0.1 --max-time 10)
for prefix in tequila guaro; do
  test "$(curl "${edge[@]}" --output /dev/null --write-out '%{http_code}' "$workspace/$prefix/api/auth/me")" = '401'
done
entry=$(curl "${edge[@]}" --fail "$workspace/tequila/")
asset=$(printf '%s' "$entry" | grep -oE 'src="/tequila/assets/[A-Za-z0-9_.-]+\.js"' | head -1 | cut -d'"' -f2)
test -n "$asset"
curl "${edge[@]}" --fail --head "$workspace$asset" > /dev/null
# Post-switch cleanup must restore the verified canonical routes if interrupted.
cp -- "$caddy_config" "$caddy_backup"
rollback_armed=false
# Allow in-flight webhook acceptance on the old backend to finish.
sleep 220
stop_standby
resume_background_queues
docker image prune -f --filter 'until=168h'
docker builder prune -af --filter 'until=168h' --keep-storage 2GB
journalctl --vacuum-size=300M || true
docker compose -f docker-compose.prod.yml --env-file .env.prod ps
