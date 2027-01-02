// Access or data changing under a request: `change` is done each time `db`
// has read what its `method` is asked, and before it answers.
export function changedDuring(db, method, change) {
  const read = db[method]
  db[method] = async (...args) => {
    const answer = await read.apply(db, args)
    await change(...args)
    return answer
  }
}
