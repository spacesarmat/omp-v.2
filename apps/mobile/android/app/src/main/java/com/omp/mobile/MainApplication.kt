package com.omp.mobile

import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost
import com.omp.torrent.engine.OmpTorrentEnginePackage

class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          // Packages that cannot be autolinked yet can be added manually here, for example:
          // add(MyReactNativePackage())
          // Manual TurboModule registration (plan Task 14): RN 0.89 codegen
          // does not generate a ReactPackage for app-embedded specs.
          add(OmpTorrentEnginePackage())
          // Manual TurboModule registration (plan Task 9): same pattern for
          // the mDNS discovery module (OmpNsdPackage lives in this package).
          add(OmpNsdPackage())
          // Manual TurboModule registration (plan Task 10): same pattern for
          // the native TLS fingerprint/transport module (OmpTlsPackage).
          add(OmpTlsPackage())
          // Manual TurboModule registration (plan task 14): same pattern for
          // the WiFi SSID provider (OmpWifiPackage lives in this package).
          add(OmpWifiPackage())
          // Manual TurboModule registration (ADR-038 player spike).
          add(OmpPlayerPackage())
        },
    )
  }

  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
  }
}
