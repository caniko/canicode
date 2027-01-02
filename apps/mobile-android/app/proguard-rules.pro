# Keep UniFFI JNA bindings, structures, and callbacks intact under R8 full mode
-keep class com.sun.jna.** { *; }
-keep class * implements com.sun.jna.** { *; }
-keep class * extends com.sun.jna.Structure { *; }
-keep class uniffi.canicode_mobile_ffi.** { *; }
-dontwarn java.awt.**
-dontwarn com.sun.jna.**

# Keep Room & WorkManager reflection constructors under AGP 9 R8 full mode
# (room-runtime 2.6.1's consumer rule omits `<init>()`, causing WorkDatabase_Impl crash)
-keep class * extends androidx.room.RoomDatabase { public <init>(...); }
-keep class androidx.work.impl.WorkDatabase_Impl { *; }
-keep class * extends androidx.work.ListenableWorker { public <init>(android.content.Context, androidx.work.WorkerParameters); }
-keep class * extends androidx.work.InputMerger { public <init>(...); }
-keep class * extends androidx.work.WorkerFactory { *; }
-keep class * extends androidx.startup.Initializer { public <init>(...); }

# Keep CameraX default provider constructors under R8 full mode
-keep class * implements androidx.camera.core.CameraXConfig$Provider { public <init>(...); }
-keep class androidx.camera.camera2.Camera2Config$DefaultProvider { *; }

# Keep AndroidShareService & ShareRecoveryWorker
-keep class dev.canicode.androidshare.AndroidShareService { *; }
-keep class dev.canicode.androidshare.ShareRecoveryWorker { *; }
