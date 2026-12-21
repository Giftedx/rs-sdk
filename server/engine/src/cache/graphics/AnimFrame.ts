import AnimBase from '#/cache/graphics/AnimBase.js';
import OnDemand from '#/engine/OnDemand.js';
import Packet from '#/io/Packet.js';
import { printFatalError } from '#/util/Logger.js';

export default class AnimFrame {
    static instances: AnimFrame[] = [];
    static order: number[] = [];
    static delays: number[] = [];

    delay: number = 0;
    base: number = 0;
    length: number = 0;
    groups: Int32Array = new Int32Array();
    x: Int32Array = new Int32Array();
    y: Int32Array = new Int32Array();
    z: Int32Array = new Int32Array();

    /**
     * Fast server-only loader extracting only frame delays (the sole field used by SeqType)
     * without decoding 3D skeletal AnimBase/tran1/tran2 transforms.
     */
    static loadDelays(): void {
        const count = OnDemand.cache.count(2);
        if (!count) {
            printFatalError('Cache not packed');
        }

        const delays = AnimFrame.delays;
        for (let i = 0; i < count; i++) {
            const src = OnDemand.cache.read(2, i, true);
            if (!src || src.length < 8) {
                continue;
            }
            const len = src.length;
            const headLen = (src[len - 8] << 8) | src[len - 7];
            const tran1Len = (src[len - 6] << 8) | src[len - 5];
            const tran2Len = (src[len - 4] << 8) | src[len - 3];
            let delPos = headLen + 2 + tran1Len + tran2Len;
            const total = (src[0] << 8) | src[1];
            let headPos = 2;
            for (let j = 0; j < total; j++) {
                const id = (src[headPos] << 8) | src[headPos + 1];
                headPos += 3; // id (2) + groupCount (1)
                delays[id] = src[delPos++];
            }
        }
    }

    static load() {
        const count = OnDemand.cache.count(2);
        if (!count) {
            printFatalError('Cache not packed');
        }

        for (let i = 0; i < count; i++) {
            const data = OnDemand.cache.read(2, i, true);
            if (data) {
                AnimFrame.unpack(data);
            }
        }
    }

    static unpack(src: Uint8Array) {
        const meta = new Packet(src);
        meta.pos = src.length - 8;

        let offset = 0;
        const head = new Packet(src);
        head.pos = offset;
        offset += meta.g2() + 2;

        const tran1 = new Packet(src);
        tran1.pos = offset;
        offset += meta.g2();

        const tran2 = new Packet(src);
        tran2.pos = offset;
        offset += meta.g2();

        const del = new Packet(src);
        del.pos = offset;
        offset += meta.g2();

        const baseData = new Packet(src);
        baseData.pos = offset;
        const baseId = AnimBase.unpack(baseData);

        const total = head.g2();
        const bases = new Int32Array(500);
        const x = new Int32Array(500);
        const y = new Int32Array(500);
        const z = new Int32Array(500);

        for (let i = 0; i < total; i++) {
            const id = head.g2();
            AnimFrame.order.push(id);

            const frame = new AnimFrame();
            frame.delay = del.g1();
            frame.base = baseId;

            const groupCount = head.g1();
            let lastGroup = -1;
            let length = 0;

            for (let group = 0; group < groupCount; group++) {
                const flags = tran1.g1();
                if (flags === 0) {
                    continue;
                }

                if (AnimBase.instances[baseId].types[group] !== AnimBase.OP_BASE) {
                    for (let cur = group - 1; cur > lastGroup; cur--) {
                        if (AnimBase.instances[baseId].types[cur] === AnimBase.OP_BASE) {
                            bases[length] = cur;
                            x[length] = 0;
                            y[length] = 0;
                            z[length] = 0;
                            length++;
                            break;
                        }
                    }
                }

                bases[length] = group;

                let defaultValue = 0;
                if (AnimBase.instances[baseId].types[group] === AnimBase.OP_SCALE) {
                    defaultValue = 128;
                }

                if ((flags & 0x1) != 0) {
                    x[length] = tran2.gsmart();
                } else {
                    x[length] = defaultValue;
                }

                if ((flags & 0x2) != 0) {
                    y[length] = tran2.gsmart();
                } else {
                    y[length] = defaultValue;
                }

                if ((flags & 0x4) != 0) {
                    z[length] = tran2.gsmart();
                } else {
                    z[length] = defaultValue;
                }

                lastGroup = group;
                length++;
            }

            frame.length = length;
            frame.groups = new Int32Array(length);
            frame.x = new Int32Array(length);
            frame.y = new Int32Array(length);
            frame.z = new Int32Array(length);

            for (let j = 0; j < length; j++) {
                frame.groups[j] = bases[j];
                frame.x[j] = x[j];
                frame.y[j] = y[j];
                frame.z[j] = z[j];
            }

            AnimFrame.instances[id] = frame;
        }
    }
}
