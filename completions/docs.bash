_docs_complete() {
    local current=${COMP_WORDS[COMP_CWORD]} candidate
    local -a choices
    COMPREPLY=()

    if (( COMP_CWORD == 1 )); then
        choices=(review index --help)
    else
        case ${COMP_WORDS[COMP_CWORD-1]} in
            --base|--jobs|--task) return 0 ;;
        esac
        case ${COMP_WORDS[1]} in
            review) choices=(--all --plan --dry-run --retry-with-astra --base --jobs --task --help) ;;
            index)  choices=(--check --help) ;;
            *) return 0 ;;
        esac
    fi

    for candidate in "${choices[@]}"; do
        [[ $candidate == "$current"* ]] && COMPREPLY+=("$candidate")
    done
    return 0
}
complete -F _docs_complete docs
