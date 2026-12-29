/**
 * What the retrying payer did with each of the benchmark's 200 purchases, in
 * the order of bench/results.json's schedule, seed 1: `2` paid twice, `1` paid
 * once, `0` never paid though it recorded that it had. Every purchase that met
 * the same fault ended the same way, so the table by fault says which is which.
 * It is written out here because the site is built without bench/. The site's
 * tests make it again from bench/results.json and compare.
 */
export const RETRYING_PAYER =
  '12212122012122220120220002121022111121200122201211' +
  '11110122111221112112012112121102122021221120221112' +
  '02220011101202022112121202111212102111021022211122' +
  '11022211110112022221221122112122212211212121221121';
