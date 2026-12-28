package com.ye.zhijiantheater.data.network

import com.ye.zhijiantheater.util.TheaterLog
import kotlinx.coroutines.CancellationException
import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

data class DiscoveredGateway(
    val host: String,
    val httpsPort: Int,
    val httpPort: Int,
) {
    val httpsBaseUrl: String get() = "https://$host:$httpsPort"
}

internal object MdnsDiscoveryStateLogic {
    data class State<T>(val listener: T?, val running: Boolean)

    fun isCurrent(state: State<*>, callback: Any): Boolean = state.listener === callback

    fun <T> onStarted(state: State<T>, callback: T): State<T> =
        if (state.listener === callback) state.copy(running = true) else state

    fun <T> onStopped(state: State<T>, callback: T): State<T> =
        if (state.listener === callback) State(listener = null, running = false) else state
}

class MdnsDiscovery(context: Context) {
    private val nsdManager = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private val _discovered = MutableStateFlow<DiscoveredGateway?>(null)
    val discovered: StateFlow<DiscoveredGateway?> = _discovered.asStateFlow()

    private val lock = Any()
    @Volatile
    private var listener: NsdManager.DiscoveryListener? = null
    @Volatile
    private var running = false

    fun start() {
        val mgr = nsdManager ?: return
        val dl = synchronized(lock) {
            if (running || listener != null) return
            object : NsdManager.DiscoveryListener {
                override fun onDiscoveryStarted(regType: String) {
                    synchronized(lock) {
                        val next = MdnsDiscoveryStateLogic.onStarted(
                            MdnsDiscoveryStateLogic.State(listener, running), this,
                        )
                        listener = next.listener
                        running = next.running
                    }
                }

                override fun onServiceFound(service: NsdServiceInfo) {
                    synchronized(lock) {
                        if (!MdnsDiscoveryStateLogic.isCurrent(
                                MdnsDiscoveryStateLogic.State(listener, running), this,
                            )) return
                    }
                    if (!service.serviceType.contains("_zhijiantheater")) return
                    try {
                        val owner = this
                        @Suppress("DEPRECATION")
                        mgr.resolveService(service, object : NsdManager.ResolveListener {
                            override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) = Unit
                            override fun onServiceResolved(resolved: NsdServiceInfo) {
                                @Suppress("DEPRECATION")
                                val host = resolved.host?.hostAddress ?: return
                                val port = resolved.port.takeIf { it > 0 } ?: 8789
                                val httpPort = resolved.attributes["http"]?.decodeToString()?.toIntOrNull() ?: 8788
                                val httpsPort = resolved.attributes["https"]?.decodeToString()?.toIntOrNull() ?: port
                                val gateway = DiscoveredGateway(host, httpsPort, httpPort)
                                synchronized(lock) {
                                    if (!MdnsDiscoveryStateLogic.isCurrent(
                                            MdnsDiscoveryStateLogic.State(listener, running), owner,
                                        )) return
                                    _discovered.value = gateway
                                }
                            }
                        })
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (err: Exception) {
                        TheaterLog.w("MdnsDiscovery", "resolve_failed", err)
                    }
                }

                override fun onServiceLost(service: NsdServiceInfo) = Unit
                override fun onDiscoveryStopped(serviceType: String) {
                    synchronized(lock) {
                        val next = MdnsDiscoveryStateLogic.onStopped(
                            MdnsDiscoveryStateLogic.State(listener, running), this,
                        )
                        listener = next.listener
                        running = next.running
                    }
                }

                override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                    synchronized(lock) {
                        val next = MdnsDiscoveryStateLogic.onStopped(
                            MdnsDiscoveryStateLogic.State(listener, running), this,
                        )
                        listener = next.listener
                        running = next.running
                    }
                }

                override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                    synchronized(lock) {
                        val next = MdnsDiscoveryStateLogic.onStopped(
                            MdnsDiscoveryStateLogic.State(listener, running), this,
                        )
                        listener = next.listener
                        running = next.running
                    }
                }
            }.also { listener = it }
        }
        try {
            mgr.discoverServices("_zhijiantheater._tcp.", NsdManager.PROTOCOL_DNS_SD, dl)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("MdnsDiscovery", "start_failed", err)
            synchronized(lock) {
                val next = MdnsDiscoveryStateLogic.onStopped(
                    MdnsDiscoveryStateLogic.State(listener, running), dl,
                )
                listener = next.listener
                running = next.running
            }
        }
    }

    fun stop() {
        val mgr = nsdManager ?: return
        val dl = synchronized(lock) {
            val current = listener ?: return
            listener = null
            running = false
            current
        }
        try {
            mgr.stopServiceDiscovery(dl)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            TheaterLog.w("MdnsDiscovery", "stop_failed", err)
        }
    }
}
