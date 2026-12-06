//! Line framing: one line under a byte limit. An oversized line is discarded
//! while it is read, keeping only the first bytes needed to recover its request
//! id (the corridor model of Jim's `frame.rs`).

pub const HEAD_BYTES: usize = 512;

#[derive(Debug, PartialEq, Eq)]
pub enum Line {
    Frame { bytes: Vec<u8>, head: Vec<u8> },
    Oversized { head: Vec<u8> },
}

pub struct LineReader {
    max: usize,
    buf: Vec<u8>,
    len: usize,
    head: Vec<u8>,
    overflow: bool,
}

impl LineReader {
    pub fn new(max: usize) -> Self {
        Self {
            max,
            buf: Vec::new(),
            len: 0,
            head: Vec::new(),
            overflow: false,
        }
    }

    /// Feeds bytes; every completed line is appended to `out`.
    pub fn push(&mut self, data: &[u8], out: &mut Vec<Line>) {
        let mut start = 0;
        while let Some(offset) = data[start..].iter().position(|b| *b == b'\n') {
            self.accumulate(&data[start..start + offset]);
            out.push(self.finish());
            start += offset + 1;
        }
        self.accumulate(&data[start..]);
    }

    fn accumulate(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        if self.head.len() < HEAD_BYTES {
            let take = (HEAD_BYTES - self.head.len()).min(chunk.len());
            self.head.extend_from_slice(&chunk[..take]);
        }
        self.len += chunk.len();
        if self.len > self.max {
            self.overflow = true;
            self.buf = Vec::new();
            return;
        }
        self.buf.extend_from_slice(chunk);
    }

    fn finish(&mut self) -> Line {
        let head = std::mem::take(&mut self.head);
        let bytes = std::mem::take(&mut self.buf);
        let overflow = self.overflow;
        self.len = 0;
        self.overflow = false;
        if overflow {
            Line::Oversized { head }
        } else {
            Line::Frame { bytes, head }
        }
    }

    #[cfg(test)]
    fn buffered(&self) -> usize {
        self.buf.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lcg(seed: u32) -> impl FnMut() -> u32 {
        let mut state = seed;
        move || {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            state
        }
    }

    fn read_all(max: usize, stream: &[u8], steps: &mut dyn FnMut() -> usize) -> Vec<Line> {
        let mut reader = LineReader::new(max);
        let mut out = Vec::new();
        let mut at = 0;
        while at < stream.len() {
            let end = (at + steps().max(1)).min(stream.len());
            reader.push(&stream[at..end], &mut out);
            at = end;
        }
        out
    }

    #[test]
    fn chunking_never_changes_the_lines() {
        let mut random = lcg(0x5eed);
        for _ in 0..200 {
            let length = (random() % 3000) as usize;
            let stream: Vec<u8> = (0..length)
                .map(|_| match random() % 12 {
                    0 => b'\n',
                    _ => (random() >> 8) as u8,
                })
                .collect();
            let whole = read_all(100, &stream, &mut || usize::MAX / 2);
            let mut step = lcg(random());
            let chunked = read_all(100, &stream, &mut || (step() % 17) as usize);
            assert_eq!(whole, chunked);
        }
    }

    #[test]
    fn an_oversized_line_is_discarded_while_it_is_read() {
        let mut reader = LineReader::new(1024);
        let mut out = Vec::new();
        let head = br#"{"requestId":7,"pad":""#;
        reader.push(head, &mut out);
        for _ in 0..1000 {
            reader.push(&[b'x'; 4096], &mut out);
            assert_eq!(
                reader.buffered(),
                0,
                "no more than the limit is ever retained"
            );
        }
        reader.push(b"\n", &mut out);
        match out.as_slice() {
            [Line::Oversized { head: kept }] => {
                assert_eq!(kept.len(), HEAD_BYTES);
                assert!(kept.starts_with(head));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn a_line_of_exactly_the_limit_is_kept_and_one_more_byte_is_not() {
        let mut out = Vec::new();
        let mut reader = LineReader::new(8);
        reader.push(b"12345678\n123456789\nok\n", &mut out);
        assert!(matches!(&out[0], Line::Frame { bytes, .. } if bytes == b"12345678"));
        assert!(matches!(&out[1], Line::Oversized { .. }));
        assert!(matches!(&out[2], Line::Frame { bytes, .. } if bytes == b"ok"));
    }
}
