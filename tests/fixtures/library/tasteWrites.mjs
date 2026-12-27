export function tasteWrites(database, save) {
  return {
    put(key, genres) {
      database().mutate('library:storeGenres', { key, genres });
      save();
    },
    setAutoAnalyze(enabled) {
      database().mutate('library:setAutoAnalyze', { enabled });
      save();
    },
  };
}
