#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>

// 所有 AppKit 调用都在 Blender 主线程上。坐标以主屏左上角为原点，单位为点。
static __weak NSWindow *mainWindow;
static NSPanel *bar;
static NSRect savedFrame;
static NSWindowStyleMask savedStyle;
static BOOL savedShadow, attached, parked, expanded, folded;
static NSPoint offset;
static NSInteger action, hostNumber;
static CGFloat insetRight, insetBottom;
static NSHashTable<NSWindow *> *suspended;
static NSButton *refButton;
static double feedbackUntil;
static double now(void) { return NSProcessInfo.processInfo.systemUptime; }
static CGFloat top(void) { return NSMaxY(NSScreen.screens.firstObject.frame); }

static void placeBar(void) {
    NSRect f = mainWindow.frame;
    CGFloat width = folded ? 50 : 208;
    CGFloat left = MIN(MAX(offset.x, 2), MAX(2, NSWidth(f) - width - 2));
    CGFloat down = MIN(MAX(offset.y, 2), MAX(2, NSHeight(f) - 38));
    [bar setFrame:NSMakeRect(NSMinX(f)+left, NSMaxY(f)-down-36, width, 36) display:YES];
}

@interface CKDockStrip : NSView
@property NSPoint anchor;
@property NSPoint start;
@end
@implementation CKDockStrip
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
- (void)mouseDown:(NSEvent *)event { self.anchor = NSEvent.mouseLocation; self.start = offset; }
- (void)mouseDragged:(NSEvent *)event {
    NSPoint p = NSEvent.mouseLocation;
    offset = NSMakePoint(self.start.x+p.x-self.anchor.x, self.start.y+self.anchor.y-p.y);
    placeBar();
}
- (void)mouseUp:(NSEvent *)event {
    offset = NSMakePoint(NSMinX(bar.frame)-NSMinX(mainWindow.frame), NSMaxY(mainWindow.frame)-NSMaxY(bar.frame));
}
- (void)drawRect:(NSRect)dirty {
    [[NSColor colorWithWhite:0.12 alpha:0.96] setFill];
    [[NSBezierPath bezierPathWithRoundedRect:self.bounds xRadius:10 yRadius:10] fill];
    [NSColor.secondaryLabelColor setFill];
    for (int x=7; x<=11; x+=4) for (int y=12; y<=24; y+=6)
        [[NSBezierPath bezierPathWithOvalInRect:NSMakeRect(x,y,2,2)] fill];
}
- (void)press:(NSButton *)sender {
    if (sender.tag == 1) action = 1;
    if (sender.tag == 2) { expanded = !expanded; sender.title = expanded ? @"↙" : @"⛶"; }
    if (sender.tag == 3) action = 3;
    if (sender.tag == 4) {
        folded = !folded;
        for (NSView *v in self.subviews) if (v != sender) v.hidden = folded;
        sender.title = folded ? @"›" : @"‹";
        placeBar();
    }
}
- (void)add:(NSInteger)tag title:(NSString *)title hint:(NSString *)hint x:(CGFloat)x width:(CGFloat)width {
    NSButton *b = [NSButton buttonWithTitle:title target:self action:@selector(press:)];
    b.frame = NSMakeRect(x, 2, width, 32); b.bordered = NO; b.tag = tag; b.toolTip = hint;
    b.font = [NSFont systemFontOfSize:tag == 1 ? 12 : 18 weight:NSFontWeightMedium];
    b.contentTintColor = tag == 1 ? NSColor.systemOrangeColor : NSColor.whiteColor;
    b.refusesFirstResponder = YES;
    [self addSubview:b];
    if (tag == 1) refButton = b;
}
@end

static void createBar(void) {
    folded = expanded = NO; offset = NSMakePoint(16, 62);
    bar = [[NSPanel alloc] initWithContentRect:NSMakeRect(0,0,208,36)
        styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
        backing:NSBackingStoreBuffered defer:NO];
    bar.opaque = NO; bar.backgroundColor = NSColor.clearColor; bar.hidesOnDeactivate = NO;
    bar.becomesKeyOnlyIfNeeded = YES; bar.level = NSNormalWindowLevel;
    bar.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    CKDockStrip *strip = [[CKDockStrip alloc] initWithFrame:bar.contentView.bounds];
    bar.contentView = strip;
    [strip add:4 title:@"‹" hint:@"收起或展开 · 拖动左侧圆点移动" x:17 width:28];
    [strip add:1 title:@"引用选中项" hint:@"将所选对象添加到当前对话" x:45 width:87];
    [strip add:2 title:@"⛶" hint:@"铺满屏幕或回到面板" x:132 width:34];
    [strip add:3 title:@"↗" hint:@"恢复为独立窗口，不关闭工程" x:169 width:34];
    placeBar(); [mainWindow addChildWindow:bar ordered:NSWindowAbove];
}

static NSWindowLevel savedLevel;
static id keyObserver, activationObserver;

// 宿主已在前台时，点击输入框仍可能把整扇宿主窗口提到最前。
// 只在这对窗口处于前台时保持高一层，不能按失焦后的固定时间降层。
static void setRaised(BOOL raised) {
    NSWindowLevel level = raised ? NSNormalWindowLevel + 1 : savedLevel;
    if (mainWindow.level == level) return;
    mainWindow.level = level;
    bar.level = level;
}

static void observeFocus(void) {
    savedLevel = mainWindow.level;
    NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
    keyObserver = [center addObserverForName:NSWindowDidBecomeKeyNotification object:nil queue:nil usingBlock:^(NSNotification *note) {
        setRaised(!parked && note.object == mainWindow);
    }];
    // 停放时没有可供 Dock 激活的窗口。用户切回 Blender 时交还独立窗口。
    activationObserver = [center addObserverForName:NSApplicationDidBecomeActiveNotification object:NSApp queue:nil usingBlock:^(NSNotification *note) {
        if (parked) action = 3;
    }];
    setRaised(mainWindow.keyWindow);
}

static void park(void) {
    if (!attached || parked) return;
    parked = YES;
    setRaised(NO);
    suspended = [NSHashTable weakObjectsHashTable];
    for (NSWindow *w in NSApp.orderedWindows) {
        if (w != mainWindow && w.visible && [w isMemberOfClass:mainWindow.class]) {
            [suspended addObject:w]; [w orderOut:nil];
        }
    }
    [mainWindow orderOut:nil];
}
static void unpark(void) {
    for (NSWindow *w in suspended) if ([NSApp.windows containsObject:w])
        [w orderWindow:NSWindowAbove relativeTo:mainWindow.windowNumber];
    suspended = nil; parked = NO;
}
void ck_release(void) {
    NSWindow *w = mainWindow;
    if (!attached) { hostNumber = 0; return; }
    attached = NO;
    [NSNotificationCenter.defaultCenter removeObserver:keyObserver];
    [NSNotificationCenter.defaultCenter removeObserver:activationObserver];
    keyObserver = activationObserver = nil;
    setRaised(NO);
    if (bar.parentWindow) [bar.parentWindow removeChildWindow:bar];
    [bar orderOut:nil]; bar = nil; refButton = nil;
    if (w && [NSApp.windows containsObject:w]) {
        w.styleMask = savedStyle; w.hasShadow = savedShadow;
        [w setFrame:savedFrame display:YES];
        if (NSApp.active) [w makeKeyAndOrderFront:nil];
        else [w orderFront:nil];
    }
    unpark(); hostNumber = 0; action = 0;
}
void ck_feedback(const char *message) {
    refButton.title = [NSString stringWithUTF8String:message]; feedbackUntil = now()+1.5;
}

// 首次用按钮的真实屏幕坐标校准右边距、下边距，之后按宿主窗口号跟随。
// page = [宿主 x,y,w,h, 指针屏幕 x,y, 指针页内 x,y, 页面宽高, DPR]。
int ck_tick(int pid, int mode, const double *page) {
    @autoreleasepool {
        if (action == 3) return 3;
        if (mode == 0) { park(); return 0; }
        if (attached && (!mainWindow || ![NSApp.windows containsObject:mainWindow])) { ck_release(); return -2; }
        if (feedbackUntil && now() > feedbackUntil) { feedbackUntil = 0; refButton.title = @"引用选中项"; }
        if (action) { NSInteger result = action; action = 0; return (int)result; }
        NSArray *list = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        NSInteger hostIndex = -1, selfIndex = -1, index = -1, firstHostWindow = 0;
        CGRect host = CGRectZero;
        for (NSDictionary *item in list) {
            index++;
            NSInteger number = [item[(id)kCGWindowNumber] integerValue];
            if (attached && number == mainWindow.windowNumber) selfIndex = index;
            if ([item[(id)kCGWindowOwnerPID] intValue] != pid || [item[(id)kCGWindowLayer] intValue] != 0) continue;
            CGRect r;
            if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)item[(id)kCGWindowBounds], &r)) continue;
            if (!firstHostWindow && !CGRectIsEmpty(r) && [item[(id)kCGWindowAlpha] doubleValue] > 0) firstHostWindow = number;
            if (hostNumber ? number != hostNumber : (fabs(r.origin.x-page[0])>3 || fabs(r.origin.y-page[1])>3 || fabs(r.size.width-page[2])>3 || fabs(r.size.height-page[3])>3)) continue;
            host = r; hostIndex = index; hostNumber = number;
        }
        if (hostIndex < 0) {
            if (!attached) return -1;
            // 最小化和切换桌面只需停放；原宿主窗口已销毁时不能一直等旧窗口号。
            NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)hostNumber));
            if ([windows.firstObject[(id)kCGWindowOwnerPID] intValue] != pid) return 3;
            park(); return 0;
        }
        NSScreen *screen = NSScreen.screens.firstObject;
        CGFloat area = 0;
        NSRect windowFrame = NSMakeRect(host.origin.x, top()-CGRectGetMaxY(host), host.size.width, host.size.height);
        for (NSScreen *s in NSScreen.screens) {
            NSRect overlap = NSIntersectionRect(s.frame, windowFrame);
            if (NSWidth(overlap)*NSHeight(overlap)>area) { area = NSWidth(overlap)*NSHeight(overlap); screen = s; }
        }
        CGFloat zoom = page[10] / screen.backingScaleFactor;
        CGFloat width = round(page[8]*zoom), height = round(page[9]*zoom);
        if (!attached) {
            insetRight = round(page[0]+page[2]-page[4]+page[6]*zoom-width);
            insetBottom = round(page[1]+page[3]-page[5]+page[7]*zoom-height);
            if (insetRight < -2 || insetBottom < -2 || insetRight+width>page[2]+2 || insetBottom+height>page[3]+2) {hostNumber = 0; return -1;}
            insetRight = MAX(0,insetRight); insetBottom = MAX(0,insetBottom);
            // 保持对同一主窗口的弱引用，避免重新吸附时选到偏好设置等独立窗口。
            NSWindow *w = mainWindow ?: NSApp.mainWindow;
            if (!w) for (NSWindow *candidate in NSApp.orderedWindows) {
                if (candidate.visible && candidate.canBecomeMainWindow && !candidate.miniaturized) { w = candidate; break; }
            }
            if (!w || !w.visible || w.miniaturized || (w.styleMask & NSWindowStyleMaskFullScreen)) return -2;
            mainWindow = w; savedFrame = w.frame; savedStyle = w.styleMask; savedShadow = w.hasShadow;
            attached = YES; w.styleMask = NSWindowStyleMaskBorderless; w.hasShadow = NO; createBar();
            observeFocus();
        }
        NSRect target = NSMakeRect(NSMaxX(windowFrame)-insetRight-width, NSMinY(windowFrame)+insetBottom, width, height);
        if (expanded) target = screen.visibleFrame;
        if (!expanded && (width < 1 || height < 1 || !NSContainsRect(windowFrame,target))) { park(); return 0; }
        BOOL changed = !NSEqualRects(mainWindow.frame, target);
        if (changed) { [mainWindow setFrame:target display:YES]; placeBar(); }
        pid_t front = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
        BOOL hostActive = front == pid && hostNumber == firstHostWindow;
        BOOL blenderActive = NSApp.active && mainWindow.keyWindow;
        BOOL raise = hostActive || blenderActive;
        BOOL lower = !raise && mainWindow.level != savedLevel;
        setRaised(raise);
        if (lower || parked || selfIndex < 0 || selfIndex > hostIndex) {
            [mainWindow orderWindow:NSWindowAbove relativeTo:hostNumber];
            if (parked) unpark();
        }
        return 0;
    }
}
