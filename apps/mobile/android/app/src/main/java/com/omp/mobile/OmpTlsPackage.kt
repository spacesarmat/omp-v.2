package com.omp.mobile

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.omp.mobile.generated.NativeOmpTlsSpec

/**
 * Manual registration of [OmpTlsModule] (plan Task 10), mirroring
 * OmpNsdPackage/OmpTorrentEnginePackage: RN 0.89 codegen generates only the
 * abstract Java spec class for app-embedded TurboModules (no ReactPackage),
 * so the module is registered here by hand and added to `MainApplication`'s
 * PackageList. [BaseReactPackage] + `isTurboModule = true` follows the RN 0.89
 * turbo-module delegate path (see OmpTorrentEnginePackage KDoc).
 */
class OmpTlsPackage : BaseReactPackage() {

    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        when (name) {
            NativeOmpTlsSpec.NAME -> OmpTlsModule(reactContext)
            else -> null
        }

    override fun getReactModuleInfoProvider(): ReactModuleInfoProvider =
        ReactModuleInfoProvider {
            mapOf(
                NativeOmpTlsSpec.NAME to
                    ReactModuleInfo(
                        NativeOmpTlsSpec.NAME,
                        OmpTlsModule::class.java.name,
                        false, // canOverrideExistingModule
                        false, // needsEagerInit
                        false, // isCxxModule
                        true, // isTurboModule
                    ),
            )
        }
}