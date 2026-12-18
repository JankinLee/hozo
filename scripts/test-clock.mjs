const RealDate = globalThis.Date;
const fixedTime = RealDate.parse('2026-12-16T12:00:00.000Z');
const offset = fixedTime - RealDate.now();

class TestDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) {
      super(RealDate.now() + offset);
    } else {
      super(...args);
    }
  }

  static now() {
    return RealDate.now() + offset;
  }
}

globalThis.Date = TestDate;
