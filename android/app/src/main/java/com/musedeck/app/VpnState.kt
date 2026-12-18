package com.musedeck.app

/**
 * State machine rute VPN global (seluruh aplikasi, bukan per akun),
 * meniru `src/shared/route.js` desktop. Modul murni, bisa di-unit-test.
 *
 * - [Status.DIRECT]     : VPN mati, IP asli.
 * - [Status.CONNECTING] : menyambung; muatan WebView DIBLOKIR (fail-closed).
 * - [Status.CONNECTED]  : tunnel terverifikasi (IP terlihat berubah).
 * - [Status.FAILED]     : gagal/putus; tetap DIBLOKIR sampai pengguna
 *                         memilih coba lagi atau mematikan VPN. Tidak
 *                         pernah diam-diam bocor ke IP asli.
 */
enum class VpnStatus { DIRECT, CONNECTING, CONNECTED, FAILED }

data class VpnState(
    val status: VpnStatus = VpnStatus.DIRECT,
    val profileId: String? = null,
    val profileName: String? = null,
    val ipBefore: String? = null,
    val ipNow: String? = null,
    val message: String = "VPN mati — memakai IP asli.",
    val generation: Long = 0
) {
    /** True selama muatan akun tidak boleh jalan (fail-closed). */
    val blocked: Boolean
        get() = status == VpnStatus.CONNECTING || status == VpnStatus.FAILED

    val vpnDesired: Boolean
        get() = status != VpnStatus.DIRECT
}

sealed interface VpnEvent {
    data class ConnectStart(
        val profileId: String,
        val profileName: String,
        val ipBefore: String?
    ) : VpnEvent

    data class ConnectOk(val ipNow: String) : VpnEvent
    data class ConnectFail(val message: String) : VpnEvent
    data class GoDirect(val ipNow: String?) : VpnEvent
    data class IpRefresh(val ipNow: String?) : VpnEvent
}

/**
 * Transisi murni. Setiap ConnectStart/GoDirect menaikkan generation; hasil
 * async dari generation lama harus diabaikan pemanggil (cek isCurrent) —
 * itulah yang membuat toggle cepat beruntun tidak race.
 */
fun transition(state: VpnState, event: VpnEvent): VpnState = when (event) {
    is VpnEvent.ConnectStart -> state.copy(
        status = VpnStatus.CONNECTING,
        profileId = event.profileId,
        profileName = event.profileName,
        ipBefore = event.ipBefore ?: state.ipBefore,
        ipNow = null,
        message = "Menyambung… muatan diblokir sementara supaya IP asli tidak bocor.",
        generation = state.generation + 1
    )
    is VpnEvent.ConnectOk ->
        if (state.status != VpnStatus.CONNECTING) state else state.copy(
            status = VpnStatus.CONNECTED,
            ipNow = event.ipNow,
            message = "VPN terhubung. Semua akun memakai IP ini."
        )
    is VpnEvent.ConnectFail ->
        if (state.status != VpnStatus.CONNECTING && state.status != VpnStatus.CONNECTED) {
            state
        } else {
            state.copy(
                status = VpnStatus.FAILED,
                ipNow = null,
                message = event.message.ifBlank { "Gagal menyambung." }
            )
        }
    is VpnEvent.GoDirect -> state.copy(
        status = VpnStatus.DIRECT,
        profileId = null,
        profileName = null,
        ipBefore = null,
        ipNow = event.ipNow,
        message = "VPN mati — memakai IP asli.",
        generation = state.generation + 1
    )
    is VpnEvent.IpRefresh -> state.copy(ipNow = event.ipNow ?: state.ipNow)
}

fun isCurrent(state: VpnState, generation: Long): Boolean = state.generation == generation
