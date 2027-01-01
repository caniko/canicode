{
  gradle,
  gradleFlags,
  pkg,
}: let
  # Resolve the release classpaths without building either JNI target.
  updatePkg = pkg.overrideAttrs {
    gradleUpdateTask = "androidReleaseDeps";
    gradleFlags = gradleFlags ++ ["--init-script" "${./update-android-deps.gradle}"];
  };
  mitmCache = gradle.fetchDeps {
    pkg = updatePkg;
    data = ./android-gradle-mitm-deps.json;
    bwrapFlags = ''--ro-bind "$PWD" "$PWD"'';
  };
in
  mitmCache.passthru.updateScript
