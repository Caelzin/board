package ru.endls.board

import android.content.Intent
import android.os.SystemClock
import android.view.InputDevice
import android.view.MotionEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class InboxTest {
    @Test fun swipeMarksReadOnlyWhenReleasedPastThreshold() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val intent = Intent(instrumentation.targetContext, ComponentActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val activity = instrumentation.startActivitySync(intent) as ComponentActivity
        try {
            val reads = AtomicInteger()
            val item = JSONObject("""{"id":17,"seen":false,"cardTitle":"Карточка"}""")
            val measured = CountDownLatch(1)
            var row = Rect.Zero
            instrumentation.runOnMainSync {
                activity.setContent {
                    MaterialTheme {
                        Box(Modifier.onGloballyPositioned {
                            row = it.boundsInWindow()
                            if (!row.isEmpty) measured.countDown()
                        }) { InboxRow(item, false, { reads.incrementAndGet() }, {}) }
                    }
                }
            }
            assertTrue("Notification row was laid out", measured.await(15, TimeUnit.SECONDS))
            val left = row.left + row.width * .15f
            val right = row.right - row.width * .15f
            val y = row.center.y
            fun gesture(destination: Float, finish: Int) {
                val started = SystemClock.uptimeMillis()
                fun inject(action: Int, x: Float) {
                    val event = MotionEvent.obtain(started, SystemClock.uptimeMillis(), action, x, y, 0)
                    event.source = InputDevice.SOURCE_TOUCHSCREEN
                    try { instrumentation.runOnMainSync { activity.dispatchTouchEvent(event) } }
                    finally { event.recycle() }
                }
                inject(MotionEvent.ACTION_DOWN, right)
                for (step in 1..8) {
                    SystemClock.sleep(20)
                    inject(MotionEvent.ACTION_MOVE, right + (destination - right) * step / 8)
                }
                instrumentation.waitForIdleSync()
                assertEquals(0, reads.get())
                inject(finish, destination)
                instrumentation.waitForIdleSync()
                SystemClock.sleep(200)
            }
            gesture(right - row.width * .07f, MotionEvent.ACTION_UP)
            assertEquals(0, reads.get())
            gesture(left, MotionEvent.ACTION_CANCEL)
            assertEquals(0, reads.get())
            gesture(left, MotionEvent.ACTION_UP)
            assertEquals(1, reads.get())
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
