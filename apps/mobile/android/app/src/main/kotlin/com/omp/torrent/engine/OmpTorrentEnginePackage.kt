package com.omp.torrent.engine

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.omp.mobile.generated.NativeOmpTorrentEngineSpec

/**
 * Manual registration of [OmpTorrentEngineModule] (plan Task 14).
 *
 * RN 0.89 codegen does NOT generate a ReactPackage for app-embedded specs
 * (only the abstract Java spec class + the C++ JSI glue), so the module is
 * registered here by hand and added to `MainApplication`'s PackageList.
 *
 * Deviation from the dispatch text, documented in the Task 14 report:
 * [BaseReactPackage] is used, not `TurboReactPackage` — in RN 0.89
 * `TurboReactPackage` is `@Deprecated("Use BaseReactPackage instead")` and
 * is just an alias of `BaseReactPackage`. The turbo-module delegate
 * registers `BaseReactPackage` providers via [getModule] +
 * [ReactModuleInfoProvider], resolving the module only when
 * `ReactModuleInfo.isTurboModule == true` (hence the `true` below); the
 * legacy `createNativeModules` path would require the
 * `useTurboModuleInterop` flag and is deliberately avoided. Modelled on
 * `CoreReactPackage` (RN core).
 */
class OmpTorrentEnginePackage : BaseReactPackage() {

    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        when (name) {
            NativeOmpTorrentEngineSpec.NAME -> OmpTorrentEngineModule(reactContext)
            else -> null
        }

    override fun getReactModuleInfoProvider(): ReactModuleInfoProvider =
        ReactModuleInfoProvider {
            mapOf(
                NativeOmpTorrentEngineSpec.NAME to
                    ReactModuleInfo(
                        NativeOmpTorrentEngineSpec.NAME,
                        OmpTorrentEngineModule::class.java.name,
                        false, // canOverrideExistingModule
                        false, // needsEagerInit
                        false, // isCxxModule
                        true, // isTurboModule
                    ),
            )
        }
}