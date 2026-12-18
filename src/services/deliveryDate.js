// Earliest valid delivery event wins. Unknown legacy dates sort last.
function asDate(input) {
  return { $convert: { input, to: "date", onError: null, onNull: null } };
}

export function completedPipeline(filter, page, limit) {
  return [
    { $match: filter },
    { $set: { deliveredAt: { $ifNull: [
      { $min: { $map: {
        input: { $filter: {
          input: { $ifNull: ["$statusHistory", []] }, as: "event",
          cond: { $eq: ["$$event.status", "delivered"] },
        } },
        as: "delivery", in: asDate("$$delivery.createdAt"),
      } } },
      asDate("$deliveredAt"),
    ] } } },
    { $sort: { deliveredAt: -1, _id: -1 } },
    { $skip: (page - 1) * limit },
    { $limit: limit },
  ];
}
