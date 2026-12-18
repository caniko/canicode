#!/usr/bin/env bash
set -euo pipefail
: "${templates:?}" "${out:?}" "${revision:?}" "${binary:?}" "${capabilities:?}" "${rates:?}"
[[ ${objectiveBudgetUsdMicros:?} =~ ^[1-9][0-9]*$ ]]

src=$templates/policy-packs/openai-astra-sol
pack=$out/pack
mkdir -p "$pack/prompts"

jq -e --arg rev "$revision" --slurpfile profile "$templates/omp/wire-profile.example.json" '
  .account_verified == true and .production_ready == true and
  .canicode_commit == $rev and .adapter_version == $profile[0].version and
  (.observed_at | fromdateiso8601 > 0) and
  ([.routes[].route_id] | sort == ["budget", "primary"]) and
  any(.routes[]; .route_id == "primary" and .account_available == "supported" and
      .exact_input_count == "supported" and .provider_model_id == $profile[0].model)
' "$capabilities" >/dev/null
jq -e '
  .verified == true and .billing_route == "api" and .rate_card_id != "uncommissioned-template" and
  (.effective_from | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")) and
  (.source_urls | length > 0) and
  ([.entries[] | select(.execution_mode == "standard" and .context_bracket == "at_or_below_272000_input") | .route_id] | sort == ["budget", "primary"]) and
  all(.entries[]; all(.uncached_input, .cached_input, .output; type == "string" and test("^[0-9]+([.][0-9]+)?$")))
' "$rates" >/dev/null
install -m444 "$capabilities" "$pack/capabilities.json"
install -m444 "$rates" "$pack/rates.json"
install -m444 "$src"/prompts/{main,coordinator,leaf,reviewer,visual}.md "$pack/prompts/"
jq --arg budget "$objectiveBudgetUsdMicros" '
  .settings.enabled = true | .settings.routing.mode = "observation_only" |
  .settings.objective_budget_usd_micros = $budget
' "$src/policy.json" >"$pack/policy.json"
(
  cd "$pack"
  sha256sum policy.json capabilities.json rates.json prompts/*.md |
    jq -Rn --slurpfile manifest "$src/manifest.json" '
      (reduce inputs as $line ({}; ($line | split("  ")) as [$hash, $path] | .[$path] = $hash)) as $digests |
      if ($digests | keys) == ($manifest[0].fileDigests | keys) and ($digests | length) == 8
      then $manifest[0] | .fileDigests = $digests else error("unexpected policy resources") end
    ' >manifest.json
)
install -m444 "$templates/omp/omp-overlay.example.yml" "$out/omp-overlay.yml"
jq --arg binary "$binary" --rawfile prefix "$pack/prompts/main.md" '
  .binary = $binary | .cacheKey = "canicode:observation" | .developer = $prefix
' "$templates/omp/wire-profile.example.json" >"$out/wire-profile.json"
