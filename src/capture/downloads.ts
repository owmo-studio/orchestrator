declare global {
    interface Window {
        // How many files the artwork has asked to download with a link.
        owmoRequestedDownloads: number;
    }
}

// Puppeteer serializes this function into each new document before artwork runs, so it can't use anything outside it.
// Chrome starts at most 10 downloads a second from one frame and silently drops the rest, such as most of the
// 66 views of a Looking Glass image. So every download starts from a small hidden frame, and each takes only 10.
export function startEveryDownload() {
    if (window !== window.top) return;
    const downloadsPerFrame = 10;
    const click = HTMLElement.prototype.click;
    const dispatchEvent = EventTarget.prototype.dispatchEvent;
    let frame: HTMLIFrameElement | undefined;
    let started = 0;
    window.owmoRequestedDownloads = 0;

    // Chrome opens a link to another site instead of downloading it, so those keep working as they did.
    function isDownload(link: HTMLAnchorElement) {
        return link.hasAttribute('download') && (link.protocol === 'data:' || link.origin === window.location.origin);
    }

    function download(link: HTMLAnchorElement) {
        // The artwork's own listeners still run, and can still prevent the download.
        const event = new MouseEvent('click', {bubbles: true, cancelable: true, composed: true});
        let isPrevented = false;
        event.preventDefault();
        event.preventDefault = () => {
            isPrevented = true;
        };
        dispatchEvent.call(link, event);
        if (isPrevented) return;

        if (!frame?.contentDocument || started % downloadsPerFrame === 0) {
            frame = document.createElement('iframe');
            frame.style.display = 'none';
            document.documentElement.append(frame);
        }
        started++;
        window.owmoRequestedDownloads++;
        const copy = frame.contentDocument!.createElement('a');
        copy.href = link.href;
        copy.download = link.download;
        copy.click();
    }

    HTMLAnchorElement.prototype.click = function () {
        if (isDownload(this)) download(this);
        else click.call(this);
    };
    HTMLAnchorElement.prototype.dispatchEvent = function (event) {
        if (!(event instanceof MouseEvent && event.type === 'click' && isDownload(this))) return dispatchEvent.call(this, event);
        download(this);
        return true;
    };
}
