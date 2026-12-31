package io.github.svennefenne.muzix

import android.app.PendingIntent
import android.content.Intent
import androidx.media3.cast.CastPlayer
import androidx.media3.cast.RemoteCastPlayer
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.DeviceInfo
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.datasource.DataSourceBitmapLoader
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.datasource.cache.CacheDataSource
import android.content.Context
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.TeeAudioProcessor
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.CacheBitmapLoader
import androidx.media3.session.DefaultMediaNotificationProvider
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.android.gms.cast.CastDevice
import com.google.android.gms.cast.framework.CastContext
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/**
 * Plays the queue the web interface hands over, in a foreground service: it goes on with the
 * screen off, moves on to the next song by itself, and shows the lock screen and notification
 * player that headsets, Bluetooth and cars talk to, and it hands the queue to a Cast speaker
 * when one is chosen. Requests to the Muzix server go to its address in use (at home, or outside)
 * and carry the login cookie; requests elsewhere
 * (a radio station's logo) don't, and a speaker gets signed links instead. Away from wifi the
 * next songs are downloaded ahead, and a dropped connection is waited out (Buffering.kt).
 * Episodes and audiobooks have their places saved from here (Progress.kt), what played last is
 * kept for the next start (LastPlayed.kt), and the sleep timer runs here (Sleep.kt).
 */
class PlaybackService : MediaSessionService() {
    private var session: MediaSession? = null
    private var precache: Precache? = null
    private var progress: Progress? = null
    private var lastPlayed: LastPlayed? = null

    override fun onCreate() {
        super.onCreate()
        Crashes.install(this)
        val http = DefaultHttpDataSource.Factory()
            .setUserAgent(USER_AGENT)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(120_000)          // a chip tune is rendered before its first byte
            .setAllowCrossProtocolRedirects(true)
        // on the server's address in use (a song queued at home plays on outside), with the login
        val signedIn = ResolvingDataSource.Factory(http) { spec ->
            if (!Server.owns(spec.uri)) spec
            else spec.withUri(Server.current(spec.uri)).let { if (Server.cookie.isEmpty()) it else it.withAdditionalHeaders(mapOf("Cookie" to Server.cookie)) }
        }
        val data = DefaultDataSource.Factory(this, signedIn)
        // the player reads what was downloaded ahead, and streams the rest
        val cache = AudioCache.get(this)
        val reading = CacheDataSource.Factory().setCache(cache).setUpstreamDataSourceFactory(signedIn)
            .setCacheWriteDataSinkFactory(null).setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
        val writing = CacheDataSource.Factory().setCache(cache).setUpstreamDataSourceFactory(signedIn)
        // what's downloaded comes first (Downloads.kt), found by the song's address on the server
        val downloaded = CacheDataSource.Factory().setCache(Downloads.cache(this)).setCacheKeyFactory(Downloads.keys)
            .setUpstreamDataSourceFactory(reading).setCacheWriteDataSinkFactory(null).setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
        // the sound on its way to the speaker, teed off for the visualizer's spectrum (Spectrum.kt)
        val renderers = object : DefaultRenderersFactory(this) {
            override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink? =
                DefaultAudioSink.Builder(context).setEnableFloatOutput(enableFloatOutput)
                    .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                    .setAudioProcessors(arrayOf(TeeAudioProcessor(Spectrum))).build()
        }
        val local = ExoPlayer.Builder(this, renderers)
            .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(this, downloaded))
                .setLoadErrorHandlingPolicy(PatientLoading()))
            // a long buffer rides out a weak mobile connection (an audiobook, which isn't downloaded ahead)
            .setLoadControl(DefaultLoadControl.Builder().setBufferDurationsMs(30_000, 300_000, 1_500, 3_000)
                .setTargetBufferBytes(32 shl 20).build())
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
            .setHandleAudioBecomingNoisy(true)  // headphones out: pause
            .setWakeMode(C.WAKE_MODE_NETWORK)   // the screen off doesn't stop the download
            .build()
        // the queue moves to a Google Cast speaker and back (the Cast button, or the notification's output switcher)
        val speaker = RemoteCastPlayer.Builder(this).setMediaItemConverter(CastItems(::castScreen)).build()
        val player = CastPlayer.Builder(this).setLocalPlayer(local).setRemotePlayer(speaker).build()
        precache = Precache(this, local, cache, writing).also { it.start() }
        progress = Progress(player).also { it.start() }
        lastPlayed = LastPlayed(this, player).also { it.start() }
        Companion.player = player
        sleep = Sleep(this, player, local).also { it.start() }
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        session = MediaSession.Builder(this, player)
            .setSessionActivity(open)
            .setBitmapLoader(CacheBitmapLoader(DataSourceBitmapLoader.Builder(this).setDataSourceFactory(data).build()))
            .setCallback(object : MediaSession.Callback {
                // items come from the web view's controller without their address; it travels in the request
                override fun onAddMediaItems(session: MediaSession, controller: MediaSession.ControllerInfo,
                                             items: MutableList<MediaItem>): ListenableFuture<MutableList<MediaItem>> =
                    Futures.immediateFuture(items.map { it.buildUpon().setUri(it.requestMetadata.mediaUri).build() }.toMutableList())
            })
            .build()
        setMediaNotificationProvider(DefaultMediaNotificationProvider.Builder(this).build().apply {
            setSmallIcon(R.drawable.ic_stat_muzix)
        })
    }

    /** Whether what it casts to can show a picture: it has a screen, or is a group (one of its speakers may have).
     * One that can't be asked gets it too: a speaker without a screen never fetches it. */
    private fun castScreen(): Boolean = runCatching {
        val device = CastContext.getSharedInstance(this).sessionManager.currentCastSession?.castDevice ?: return true
        device.hasCapability(CastDevice.CAPABILITY_VIDEO_OUT) || device.hasCapability(CastDevice.CAPABILITY_MULTIZONE_GROUP)
    }.getOrDefault(true)

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    /** The app's card closed in the recent apps: the phone stops playing (going Home or Back
     * keeps the task, and the music). A speaker plays on by itself; the phone only lets go of it. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        if (session?.player?.deviceInfo?.playbackType == DeviceInfo.PLAYBACK_TYPE_REMOTE) stopSelf()
        else pauseAllPlayersAndStopSelf()
    }

    override fun onDestroy() {
        player = null
        precache?.stop()
        precache = null
        progress?.stop()
        progress = null
        lastPlayed?.stop()
        lastPlayed = null
        sleep?.stop()
        sleep = null
        session?.run {
            player.release()
            release()
        }
        session = null
        super.onDestroy()
    }

    companion object {
        const val USER_AGENT = "MuzixApp/${BuildConfig.VERSION_NAME} (Android)"

        /** The session's player, while the service runs: PlayerBridge, in this same process, works it directly. */
        @Volatile var player: Player? = null

        /** The sleep timer, while the service runs: PlayerBridge sets it as the page asks. */
        @Volatile var sleep: Sleep? = null
    }
}
