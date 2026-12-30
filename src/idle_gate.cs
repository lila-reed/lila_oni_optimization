using System.Threading;

namespace Lila.OniOptimization
{
    // 主线程作决定。模拟消息可能来自其他线程，只允许它们请求一次完整刷新。
    internal sealed class IdleGate
    {
        internal const int MinimumCells = 512 * 1024;
        internal const int StabilizingFrames = 3;
        private readonly long interval;
        private int dirty = 1;
        private int remaining;
        private int lastFrame;
        private long lastRefresh;
        private int lastWorld;
        private int owner;

        internal IdleGate(long frequency)
        {
            interval = frequency / 5;
        }

        internal void Invalidate()
        {
            Interlocked.Exchange(ref dirty, 1);
        }

        internal void Reset()
        {
            Invalidate();
        }

        internal bool CanSkip(int game, int world, int frame, long now)
        {
            bool interrupted = Interlocked.Exchange(ref dirty, 0) != 0 || owner != game
                || world != lastWorld || frame != unchecked(lastFrame + 1) || now < lastRefresh;
            owner = game;
            lastWorld = world;
            lastFrame = frame;
            if (interrupted) remaining = StabilizingFrames;
            if (remaining > 0) remaining--;
            else if (now - lastRefresh < interval) return true;
            lastRefresh = now;
            return false;
        }
    }
}
