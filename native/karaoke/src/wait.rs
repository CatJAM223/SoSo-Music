use serde::Serialize;
use std::fmt::Write;

type Stroke = [(f64, f64); 11];
const DIGITS: [Stroke; 3] = [
    [
        (34., 18.),
        (38., 15.),
        (40., 14.),
        (40., 18.),
        (40., 22.),
        (40., 26.),
        (40., 29.),
        (40., 33.),
        (40., 36.),
        (40., 36.),
        (40., 36.),
    ],
    [
        (30., 17.),
        (35., 13.),
        (41., 14.),
        (48., 16.),
        (44., 23.),
        (40., 27.),
        (35., 31.),
        (30., 35.),
        (30., 36.),
        (40., 36.),
        (46., 36.),
    ],
    [
        (30., 17.),
        (35., 13.),
        (41., 14.),
        (48., 16.),
        (44., 23.),
        (42., 26.),
        (37., 26.),
        (48., 27.),
        (45., 33.),
        (42., 40.),
        (30., 35.),
    ],
];
fn ease(v: f64) -> f64 {
    let t = v.clamp(0., 1.);
    t * t * t * (t * (t * 6. - 15.) + 10.)
}
fn mix(a: f64, b: f64, p: f64) -> f64 {
    a + (b - a) * p
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub phase: &'static str,
    pub digit: Option<usize>,
    pub paths: Vec<String>,
    pub stroke_width: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stroke_dasharray: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stroke_dashoffset: Option<f64>,
}
impl Frame {
    fn trace(&mut self, from: &Stroke, to: &Stroke, p: f64, collapse: [f64; 2], arrival: [f64; 2]) {
        let turn = ease((p - 0.28) / 0.44);
        let mut path = String::new();
        for (i, (&(x, y), &(u, v))) in from.iter().zip(to).enumerate() {
            let op = if i == 0 {
                'M'
            } else if i % 2 == 1 {
                'Q'
            } else {
                ' '
            };
            write!(path, "{op}{:.2} {:.2}", mix(x, u, turn), mix(y, v, turn)).unwrap();
        }
        self.paths.push(path);
        if p > 0. && p < 1. {
            let edge = |i: usize| {
                mix(
                    mix(mix(i as f64, collapse[i], ease(p / 0.42)), arrival[i], turn),
                    i as f64,
                    ease((p - 0.58) / 0.42),
                )
            };
            self.stroke_dasharray = Some(format!("{:.4} 2", edge(1) - edge(0)));
            self.stroke_dashoffset = Some(-(edge(0) * 10000.).round() / 10000.);
        }
    }
}

pub fn frame(time: f64, next: f64, active: bool) -> Frame {
    let running = active && time.is_finite() && next.is_finite();
    let remaining = if running { next - time } else { f64::INFINITY };
    let mut f = Frame {
        phase: "hidden",
        digit: None,
        paths: vec![],
        stroke_width: 3.2,
        stroke_dasharray: None,
        stroke_dashoffset: None,
    };
    if remaining <= 0. {
        return f;
    }
    if remaining > 3.8 {
        f.phase = if remaining > 4.25 { "dots" } else { "line" };
        let t = ease((4.25 - remaining) / 0.45);
        f.stroke_width = mix(6., 3.2, t);
        let mut path = String::new();
        for i in 0..3 {
            let i = i as f64;
            let x = 18. + i * 20.;
            let phase = (time / 1.25 - i * 0.16) * std::f64::consts::TAU;
            let y = if running {
                26. - 6. * phase.sin().max(0.).powi(2)
            } else {
                26.
            };
            let y = mix(y, 26., t);
            write!(
                path,
                "M{:.2} {y:.2}L{:.2} {y:.2}",
                mix(x - 0.025, 10. + i * 56. / 3., t),
                mix(x + 0.025, 10. + (i + 1.) * 56. / 3., t)
            )
            .unwrap();
        }
        f.paths.push(path);
    } else if remaining > 3. {
        f.phase = if remaining > 3.6 { "line" } else { "countdown" };
        if remaining <= 3.6 {
            f.digit = Some(3)
        }
        let line = std::array::from_fn(|i| (10. + 5.6 * i as f64, 26.));
        f.trace(
            &line,
            &DIGITS[2],
            (3.6 - remaining) / 0.6,
            [0.42, 0.58],
            [0., 0.16],
        );
    } else {
        let d = remaining.ceil() as usize;
        f.phase = "countdown";
        f.digit = Some(d);
        let p = if d > 1 {
            (d as f64 - 0.4 - remaining) / 0.6
        } else {
            0.
        };
        let (collapse, arrival) = if d == 3 {
            ([0.65, 1.], [0., 0.35])
        } else {
            ([0., 0.52], [0.46, 0.54])
        };
        f.trace(
            &DIGITS[d - 1],
            &DIGITS[d.saturating_sub(2)],
            p,
            collapse,
            arrival,
        );
    }
    f
}
