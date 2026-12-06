#!/usr/bin/env node

import { runBrandAssetGenerator } from "./generate-brand-assets.ts";

if (import.meta.main) runBrandAssetGenerator(process.argv.slice(2));
