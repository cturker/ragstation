/**
 * The mini test every added retrieval model gets after its download (src/localModels/service.ts): ten questions,
 * each with exactly one passage that answers it, on clearly different everyday topics. A good model finds the
 * right passage first for every question; the share that it gets right tells whether its pooling and prefixes
 * (embedding) or the model itself (reranker) suit this kind of search.
 */

export type CalibrationPair = { language: "tr" | "en"; question: string; passage: string };

export const CALIBRATION_PAIRS: readonly CalibrationPair[] = [
  {
    language: "tr",
    question: "Yıllık izin kaç gün sürer?",
    passage: "Çalışanlar her yıl 14 iş günü ücretli yıllık izin kullanabilir.",
  },
  {
    language: "tr",
    question: "Ofis saat kaçta açılıyor?",
    passage: "Ofisimiz hafta içi her gün sabah 08.30 ile akşam 17.30 arasında açıktır.",
  },
  {
    language: "tr",
    question: "Şifremi unuttum, nasıl sıfırlarım?",
    passage: "Giriş ekranındaki \"Şifremi unuttum\" bağlantısına tıklayın; e-posta adresinize bir sıfırlama bağlantısı gönderilir.",
  },
  {
    language: "tr",
    question: "Faturanın son ödeme tarihi ne zaman?",
    passage: "Faturalar kesildikten sonra 15 gün içinde ödenmelidir; geciken ödemelere gecikme faizi uygulanır.",
  },
  {
    language: "tr",
    question: "Otopark ücretli mi?",
    passage: "Ziyaretçi otoparkı ilk iki saat ücretsizdir, sonrasında saat başı 30 lira ödenir.",
  },
  {
    language: "en",
    question: "How do I request a refund for a damaged product?",
    passage: "To get a refund for a damaged product, send a photo of the damage to support within 30 days of delivery.",
  },
  {
    language: "en",
    question: "Which languages does the mobile app support?",
    passage: "The mobile app is available in English, German, Spanish and Turkish.",
  },
  {
    language: "en",
    question: "What is the maximum size of a file I can upload?",
    passage: "Each uploaded file can be at most 25 MB; larger files must be split into smaller parts first.",
  },
  {
    language: "en",
    question: "Where is the cafeteria located?",
    passage: "The cafeteria is on the ground floor next to the main entrance and serves lunch from noon to two.",
  },
  {
    language: "en",
    question: "When do new employees receive their laptops?",
    passage: "New employees receive their laptop and access card from the IT desk on their first morning.",
  },
];

export type CalibrationScore = {
  /** Share of the questions whose own passage scored highest (0-1). */
  hitAt1: number;
  /** Mean reciprocal rank of the own passage (0-1). */
  mrr: number;
};

/**
 * Scores a similarity matrix: similarity[q][p] is how well question q matches passage p, and the right passage for
 * question q is p = q. A tie counts against the right passage (it is only first when it beats every other one).
 */
export function rankScores(similarity: number[][]): CalibrationScore {
  if (similarity.length === 0) return { hitAt1: 0, mrr: 0 };
  let hits = 0;
  let reciprocalRanks = 0;
  similarity.forEach((row, question) => {
    const own = row[question];
    let rank = 1;
    row.forEach((score, passage) => {
      // A score that is not a number never counts as a hit.
      if (passage !== question && (score >= own || !Number.isFinite(own))) rank += 1;
    });
    if (rank === 1) hits += 1;
    reciprocalRanks += 1 / rank;
  });
  return { hitAt1: hits / similarity.length, mrr: reciprocalRanks / similarity.length };
}
